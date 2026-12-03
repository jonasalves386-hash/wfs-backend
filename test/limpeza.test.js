'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PanelRules = require('../../front-end/panelRules');
const { LimpezaProvider, adaptLimpezaRecord } = require('../src/providers/LimpezaProvider');
const { createProviders } = require('../src/providers');
const { createPanelService } = require('../src/services/panelService');

const NOW = new Date('2026-12-03T15:00:00.000Z'); // 12:00 em São Paulo
const silent = { warn() {}, error() {}, log() {} };

const arrival = (id, flightNumber, minutes, extra = {}) => ({
  id, flightNumber, origin: 'BSB', aircraftPrefix: 'PR-MYV', chocksOn: false, gateOpen: false, rawStatus: 'O',
  eta: new Date(NOW.getTime() + minutes * 60000).toISOString(), ...extra,
});

const record = (changes = {}) => ({
  voo: 'LA3255', sentido: 'chegada', data: '2026-12-03', prefixo: 'PR-MYV',
  cancelado: false, escalado: true, estado: 'aceito', lider: 'ANA LIDER', ...changes,
});

function providerReturning(byDate, calls = []) {
  return new LimpezaProvider({
    url: 'https://limpeza.example/api/integracao/',
    apiKey: 'chave-de-teste',
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      const date = new URL(url).searchParams.get('data');
      return { status: 200, json: async () => ({ data: date, voos: byDate[date] || [] }) };
    },
  });
}

test('adapter: escalado, encerrado e cancelado', () => {
  assert.deepEqual(
    [adaptLimpezaRecord(record()).assigned, adaptLimpezaRecord(record()).completed, adaptLimpezaRecord(record()).leaderName],
    [true, false, 'ANA LIDER'],
  );
  assert.equal(adaptLimpezaRecord(record({ estado: 'encerrado' })).completed, true);
  const aguardando = adaptLimpezaRecord(record({ escalado: false, estado: 'aguardando', lider: null }));
  assert.equal(aguardando.assigned, false);
  assert.equal(aguardando.leaderName, '');
  assert.equal(adaptLimpezaRecord(record({ cancelado: true })), null);
  assert.equal(adaptLimpezaRecord(record({ sentido: 'saida' })), null);
});

test('consulta /chegadas?data= com x-api-key e casa por data + voo; sem registro = found:false', async () => {
  const calls = [];
  const provider = providerReturning({ '2026-12-03': [record(), record({ voo: 'LA3256', escalado: false, estado: 'aguardando' })] }, calls);
  const result = await provider.getStatuses([arrival('a', 'LA3255', 10), arrival('b', 'LA3256', 10), arrival('c', 'LA3257', 10)]);
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, '/api/integracao/chegadas');
  assert.equal(url.searchParams.get('data'), '2026-12-03');
  assert.equal(calls[0].options.headers['x-api-key'], 'chave-de-teste');
  assert.deepEqual(result.map((item) => [item.found, item.assigned]), [[true, true], [true, false], [false, false]]);
});

test('erro HTTP vira erro tipado sem vazar a chave', async () => {
  const provider = new LimpezaProvider({ url: 'https://limpeza.example/x', apiKey: 'segredo', fetchImpl: async () => ({ status: 401 }) });
  await assert.rejects(provider.getStatuses([arrival('a', 'LA1', 5)]), (error) =>
    error.code === 'LIMPEZA_REJECTED' && !error.message.includes('segredo'));
});

test('env: LIMPEZA_API_URL + LIMPEZA_API_KEY ligam a linha', () => {
  assert.equal(createProviders({}, silent).modes.limpeza, 'nao-integrada');
  assert.equal(createProviders({ LIMPEZA_API_URL: 'https://limpeza.example/api/integracao', LIMPEZA_API_KEY: 'x' }, silent).modes.limpeza, 'api');
});

test('cores: verde encerrada, azul escalada, cinza > 10, amarelo <= 10, vermelho <= 5; sem registro cinza', () => {
  const nowMs = NOW.getTime();
  const at = (minutes, limpeza) => ({ eta: new Date(nowMs + minutes * 60000).toISOString(), limpeza: { integrated: true, ...limpeza } });
  assert.equal(PanelRules.limpezaStatus(at(2, { completed: true, assigned: true }), nowMs), 'green');
  assert.equal(PanelRules.limpezaStatus(at(2, { assigned: true }), nowMs), 'blue');
  assert.equal(PanelRules.limpezaStatus(at(11, {}), nowMs), 'gray');
  assert.equal(PanelRules.limpezaStatus(at(10, {}), nowMs), 'yellow');
  assert.equal(PanelRules.limpezaStatus(at(5, {}), nowMs), 'red');
  assert.equal(PanelRules.limpezaStatus({ eta: at(2, {}).eta, limpeza: { integrated: false } }, nowMs), 'gray');
});

test('limpeza não trava o painel e expõe o nome da líder', async () => {
  const providers = {
    malha: { getArrivals: async () => [arrival('passou', 'LA3254', -10), arrival('futuro', 'LA3255', 8)] },
    limpeza: providerReturning({ '2026-12-03': [record({ voo: 'LA3254', escalado: false, estado: 'aguardando' }), record()] }),
  };
  const panel = await createPanelService(providers, silent).getPanelFlights(NOW);
  assert.deepEqual(panel.map((flight) => flight.id), ['futuro']);
  assert.deepEqual(panel[0].limpeza, { integrated: true, assigned: true, completed: false, leaderName: 'ANA LIDER' });
});
