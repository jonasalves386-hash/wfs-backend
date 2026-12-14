'use strict';

const {
  buildServiceKey, selectPanelCandidates, selectPanelArrivals, equipmentPending, minutesUntil,
  EQUIPMENT_HOLD_MAX_MINUTES,
} = require('../domain/panelRules');

// Por quanto tempo o último estado válido de um enriquecimento é reaproveitado
// após falhas consecutivas. Depois disso a linha volta para cinza (sem sinal),
// em vez de exibir dado antigo ou disparar vermelho por falta de informação.
const ENRICHMENT_MAX_AGE_MS = 10 * 60 * 1000;

function mapBy(items, key) {
  return new Map(items.map((item) => [item[key], item]));
}

// Trava pela Fonia (escala de traslado não trava):
// - equipe sem "na posição": até HOLD_MAX_MINUTES após o ETA;
// - escada/conveyor obrigatório sem confirmação: até EQUIPMENT_HOLD_MAX_MINUTES,
//   só com a trava de equipamentos ligada (EQUIPMENT_HOLD=on). Desligada, as
//   linhas ESCADA/CONVEYOR continuam alertando, mas não seguram o voo na tela.
function holdsForFonia(assignment, flight, now, holdEquipment) {
  // Só trava voo que a Fonia conhece: sem registro (ex.: cancelado na Fonia)
  // o voo segue a regra normal e sai pelo ETA/calço/porta.
  if (!assignment || assignment.found === false) return false;
  if (/^TRASLADO\b/i.test(String(assignment?.teamName || '').trim())) return false;
  if (!assignment?.inPosition) return true;
  return holdEquipment
    && equipmentPending(assignment?.equipment)
    && minutesUntil(flight.eta, now) >= -EQUIPMENT_HOLD_MAX_MINUTES;
}

function isIntegrated(provider) {
  if (!provider) return false;
  return typeof provider.isConfigured === 'function' ? provider.isConfigured() : true;
}

function createPanelService(providers, logger = console, {
  maxEnrichmentAgeMs = ENRICHMENT_MAX_AGE_MS,
  holdEquipment = process.env.EQUIPMENT_HOLD === 'on',
  // ESCADA/CONVEYOR: sinalização desligada por padrão (linhas cinza). Liga com
  // EQUIPMENT_SIGNALS=on no .env, sem mexer no código.
  equipmentSignals = process.env.EQUIPMENT_SIGNALS === 'on',
} = {}) {
  const lastValid = {
    fonia: { items: [], at: 0 },
    rest: { items: [], at: 0 },
    limpeza: { items: [], at: 0 },
    smartFuel: { items: [], at: 0 },
  };

  /**
   * Executa um enriquecimento. Devolve { items, available }:
   * - provider não integrado: não é chamado e a linha fica cinza;
   * - falha: reaproveita o último estado válido enquanto for recente;
   * - falha prolongada (ou sem estado anterior): linha cinza.
   */
  async function enrichment(name, label, provider, task, nowMs) {
    if (!isIntegrated(provider)) return { items: [], available: false };
    const previous = lastValid[name];
    try {
      const items = await task();
      lastValid[name] = { items, at: nowMs };
      return { items, available: true };
    } catch (error) {
      logger.error(`[painel] Falha no provider ${label}; mantendo último estado válido.`, error.code || error.message);
      const fresh = previous.at > 0 && nowMs - previous.at <= maxEnrichmentAgeMs;
      return fresh ? { items: previous.items, available: true } : { items: [], available: false };
    }
  }

  async function getPanelFlights(now = new Date()) {
    const nowMs = now.getTime();
    let arrivals;
    try {
      arrivals = await providers.malha.getArrivals(now);
    } catch (error) {
      logger.error('[painel] Falha no provider SIGA/Malha.', error.code || error.name);
      throw error;
    }

    const normalizedArrivals = arrivals.map((flight) => ({
      ...flight,
      serviceKey: flight.serviceKey || buildServiceKey(flight.eta, flight.flightNumber.replace(/^\D+/, '')),
    }));
    const candidates = selectPanelCandidates(normalizedArrivals, now);

    // Fonia e REST. são consultadas nos candidatos, antes da seleção final.
    // Só a Fonia trava o painel: voo sem "na posição" fica mesmo após
    // ETA/calço/porta. A REST. apenas colore; nunca segura voo na tela.
    const [fonia, rest] = await Promise.all([
      enrichment('fonia', 'Fonia', providers.fonia, () => providers.fonia.getAssignments(candidates, now), nowMs),
      enrichment('rest', 'REST.', providers.rest, () => providers.rest.getStatuses(candidates, now), nowMs),
    ]);
    const foniaByOperation = mapBy(fonia.items, 'operationId');
    const restByKey = mapBy(rest.items, 'serviceKey');
    const eligible = selectPanelArrivals(candidates, now, (flight) =>
      fonia.available && holdsForFonia(foniaByOperation.get(flight.id), flight, now, holdEquipment));

    // LIMPEZA só colore; nunca segura voo na tela.
    const [limpeza, smartFuel] = await Promise.all([
      enrichment('limpeza', 'Limpeza', providers.limpeza, () => providers.limpeza.getStatuses(eligible, now), nowMs),
      enrichment('smartFuel', 'Smart Fuel', providers.smartFuel, () => providers.smartFuel.getStatuses(eligible, now), nowMs),
    ]);
    const limpezaByOperation = mapBy(limpeza.items, 'operationId');
    const smartFuelByOperation = mapBy(smartFuel.items, 'operationId');

    return eligible.map((flight) => {
      const assignment = foniaByOperation.get(flight.id);
      const restStatus = restByKey.get(flight.serviceKey);
      const smartFuelStatus = smartFuelByOperation.get(flight.id);
      const limpezaStatus = limpezaByOperation.get(flight.id);
      return {
        ...flight,
        // BOX: o da Fonia (onde a troca de posição é registrada); sem registro
        // na Fonia, o da Malha SIGA como reserva.
        box: assignment?.box || flight.box,
        fonia: {
          integrated: fonia.available,
          teamName: assignment?.teamName || '',
          inPosition: Boolean(assignment?.inPosition),
        },
        stairs: {
          integrated: fonia.available && equipmentSignals,
          ...(assignment?.equipment?.stairs || { required: null, confirmed: false }),
        },
        conveyor: {
          integrated: fonia.available && equipmentSignals,
          ...(assignment?.equipment?.conveyor || { required: null, confirmed: false, label: '' }),
        },
        // Voo que a limpeza não conhece fica cinza (sem sinal), nunca alarme.
        limpeza: {
          integrated: limpeza.available && limpezaStatus?.found !== false,
          assigned: Boolean(limpezaStatus?.assigned),
          completed: Boolean(limpezaStatus?.completed),
          leaderName: limpezaStatus?.leaderName || '',
        },
        rest: {
          integrated: rest.available && restStatus?.found !== false,
          assigned: Boolean(restStatus?.assigned),
          operatorName: restStatus?.operatorName || '',
        },
        smartFuel: {
          integrated: smartFuel.available,
          assigned: Boolean(smartFuelStatus?.assigned),
          completed: Boolean(smartFuelStatus?.completed),
          teamName: smartFuelStatus?.teamName || '',
        },
      };
    });
  }

  function isMalhaStale() {
    return Boolean(providers.malha.isCacheStale?.());
  }

  return { getPanelFlights, isMalhaStale };
}

module.exports = { createPanelService, ENRICHMENT_MAX_AGE_MS };
