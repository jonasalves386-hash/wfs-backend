'use strict';

const { saoPauloDateKey } = require('../domain/panelRules');
const { normalizeFlightNumber, queryDates } = require('./FoniaProvider');

const ESTADOS_ENCERRADOS = new Set(['encerrado', 'finalizado']);

class LimpezaError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'LimpezaError';
    this.code = code;
  }
}

function text(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

function normalizeCode(value) {
  return text(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function previousDateKey(dateKey) {
  const date = new Date(`${dateKey}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

/**
 * Chegada narrow do WFS-LIMPEZA (GET /api/integracao/chegadas). Casamento com
 * a Malha por data + voo; `escalado` = líder já aceitou; `encerrado` = limpeza
 * finalizada. Voo cancelado na limpeza é ignorado.
 */
function adaptLimpezaRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (record.sentido && record.sentido !== 'chegada') return null;
  const date = text(record.data);
  const flightNumber = normalizeFlightNumber(record.voo);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !flightNumber || record.cancelado === true) return null;
  const assigned = record.escalado === true;
  return {
    date,
    flightNumber,
    prefix: normalizeCode(record.prefixo),
    assigned,
    completed: ESTADOS_ENCERRADOS.has(text(record.estado).toLowerCase()),
    leaderName: assigned ? text(record.lider) : '',
  };
}

function findRecord(records, flight) {
  const number = normalizeFlightNumber(flight.flightNumber);
  const date = saoPauloDateKey(flight.eta);
  if (!number || !date) return null;
  const sameFlight = records.filter((record) => record.flightNumber === number);
  // A limpeza vira o dia às 02:00: voo de madrugada pode estar na data anterior.
  let pool = sameFlight.filter((record) => record.date === date);
  if (!pool.length) pool = sameFlight.filter((record) => record.date === previousDateKey(date));
  if (pool.length > 1) {
    const prefix = normalizeCode(flight.aircraftPrefix);
    const samePrefix = pool.filter((record) => prefix && record.prefix === prefix);
    if (samePrefix.length) pool = samePrefix;
  }
  return pool[0] || null;
}

class LimpezaProvider {
  constructor({ url, apiKey, timeoutMs = 25000, fetchImpl = fetch } = {}) {
    this.url = text(url).replace(/\/+$/, '');
    this.apiKey = text(apiKey);
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  isConfigured() {
    return /^https?:\/\//.test(this.url) && Boolean(this.apiKey);
  }

  async getChegadas(date) {
    const url = new URL(`${this.url}/chegadas`);
    url.searchParams.set('data', date);
    const signal = AbortSignal.timeout(this.timeoutMs);

    let response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { 'x-api-key': this.apiKey, Accept: 'application/json' },
        signal,
      });
    } catch {
      if (signal.aborted) throw new LimpezaError('A consulta da Limpeza excedeu o tempo limite.', 'LIMPEZA_TIMEOUT');
      throw new LimpezaError('Não foi possível consultar a API da Limpeza.', 'LIMPEZA_UNAVAILABLE');
    }
    if (response.status !== 200) {
      throw new LimpezaError('A API da Limpeza recusou a consulta.', 'LIMPEZA_REJECTED');
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new LimpezaError('A API da Limpeza retornou uma resposta inválida.', 'LIMPEZA_INVALID_RESPONSE');
    }
    if (!Array.isArray(payload?.voos)) {
      throw new LimpezaError('A API da Limpeza retornou uma resposta inválida.', 'LIMPEZA_INVALID_RESPONSE');
    }
    return payload.voos.map(adaptLimpezaRecord).filter(Boolean);
  }

  async getStatuses(arrivals) {
    if (!this.isConfigured()) {
      throw new LimpezaError('A API da Limpeza não está configurada.', 'LIMPEZA_NOT_CONFIGURED');
    }
    const dates = queryDates(arrivals);
    if (!dates.length) return [];

    const records = (await Promise.all(dates.map((date) => this.getChegadas(date)))).flat();
    return arrivals.map((flight) => {
      const record = findRecord(records, flight);
      return {
        operationId: flight.id,
        found: Boolean(record),
        assigned: Boolean(record?.assigned),
        completed: Boolean(record?.completed),
        leaderName: record?.leaderName || '',
      };
    });
  }
}

module.exports = { LimpezaProvider, LimpezaError, adaptLimpezaRecord, findRecord };
