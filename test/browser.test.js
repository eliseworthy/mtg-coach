// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { beforeEach, expect, test, vi } from 'vitest';
import { api, checked, recentErrors, whenSignedOut } from '../public/api.js';
import { gamesLeftLine } from '../public/account.js';
import { initBugReports, openBugReport } from '../public/bugs.js';

const $ = selector => document.querySelector(selector);
function page(name) {
  const html = readFileSync('public/' + name + '.html', 'utf8');
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;
}

beforeEach(() => {
  page('index');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ signedIn: false })));
});

test('signed-out players see sign-in without a game or polling requests', async () => {
  await import('../public/app.js');
  await vi.waitFor(() => expect($('#signin').classList.contains('hidden')).toBe(false));
  expect($('#table').classList.contains('hidden')).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('the dashboard does not request player records for a non-admin', async () => {
  page('admin');
  fetch.mockResolvedValue(Response.json({ signedIn: true, user: { admin: false } }));
  await import('../public/admin.js');
  await vi.waitFor(() => expect($('#dashStatus').textContent).toMatch(/profile/i));
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('unlimited players never see a misleading zero-games warning', () => {
  expect(gamesLeftLine({ dailyGames: 1, gamesLeft: 0, unlimited: true })).toBe('');
  expect(gamesLeftLine({ dailyGames: 1, gamesLeft: 0 })).toMatch(/tomorrow/);
});

test('expired audio requests use the same sign-out flow as JSON requests', async () => {
  const expired = vi.fn();
  whenSignedOut(expired);
  await expect(checked(new Response('', { status: 401 }))).rejects.toMatchObject({ status: 401 });
  expect(expired).toHaveBeenCalledOnce();
  whenSignedOut(() => {});
});

test('network diagnostics omit query parameters', async () => {
  fetch.mockRejectedValue(new Error('offline'));
  await expect(api('/api/game?private=hand')).rejects.toThrow('offline');
  expect(recentErrors().at(-1)).toContain('/api/game');
  expect(recentErrors().at(-1)).not.toContain('private');
});

test('reporting a message respects opting out of attaching the game', async () => {
  $('#table').classList.remove('hidden');
  $('#bugReport').showModal = vi.fn();
  initBugReports();
  openBugReport({ about: 'Draw one card' });
  $('#bugIncludeGame').checked = false;
  $('#bugText').value = '  Wrong turn  ';
  $('#bugForm').dispatchEvent(new Event('submit', { cancelable: true }));
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ text: 'Wrong turn', includeGame: false });
});

test('a resumed game hides opposing cards and updates life totals after a player message', async () => {
  vi.resetModules();
  const { Game } = await import('../src/game.js');
  const { CardDB } = await import('../src/cards.js');
  const game = Game.create({
    playerName: 'Sam',
    agentDeck: { commanders: ['Talrand, Sky Summoner'], cards: [{ name: 'Island', count: 99 }] },
  }, new CardDB('test/fixtures/cards.json'));
  game.cards.put({ name: 'Dryad Arbor', type_line: 'Land Creature — Forest Dryad', power: '1', toughness: '1' });
  game.playerPermanent({ action: 'add', name: 'Island', count: 2, tapped: true });
  game.playerPermanent({ action: 'add', name: 'Dryad Arbor' });
  game.playerPermanent({ action: 'add', name: 'Sol Ring' });
  const messages = [];
  fetch.mockImplementation(async (path, options) => {
    if (path === '/api/me') return Response.json({ signedIn: true, user: { name: 'Sam' } });
    if (path === '/api/voice') return Response.json({ voices: [] });
    if (path === '/api/game') return Response.json(game.publicView());
    if (path === '/api/message') {
      messages.push(JSON.parse(options.body).text);
      game.playerPermanent({ action: 'remove', name: 'Island' });
      game.s.human.life = 38;
      return Response.json({ view: game.publicView() });
    }
    throw new Error('Unexpected request: ' + path);
  });
  await import('../public/app.js');
  await vi.waitFor(() => expect($('#humanName').textContent).toBe('Sam'));
  expect($('#agentHand').textContent).not.toContain('Island');
  expect($('#humanLife').textContent).toBe('40');
  const lands = () => [...document.querySelectorAll('#humanZones .zone')].find(el => el.querySelector('h4').textContent.startsWith('Lands'));
  expect(lands().querySelector('.n').textContent).toBe('3');
  expect(lands().querySelectorAll('.tapped')).toHaveLength(2);
  expect(lands().textContent).toContain('Dryad Arbor');
  expect(lands().textContent).not.toContain('Sol Ring');
  $('#sayInput').value = '  I sacrifice an Island and lose two life.  ';
  $('#sayForm').dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => expect($('#humanLife').textContent).toBe('38'));
  expect(lands().querySelector('.n').textContent).toBe('2');
  expect(messages).toEqual(['I sacrifice an Island and lose two life.']);
});

test('resuming a game renders returned lands once and conceals a morph',async()=>{
  vi.resetModules();
  const {Game}=await import('../src/game.js');
  const {CardDB}=await import('../src/cards.js');
  const cards=new CardDB('test/fixtures/cards.json');
  const game=Game.create({agentDeck:{commanders:[],cards:[{name:'Forest',count:99}]}},cards);
  game.playerInfo({graveyard_add:['Forest']});
  game.playerPermanent({action:'add',name:'Forest',from:'graveyard'});
  game.playerPermanent({action:'add',name:'Island'});
  game.s.agent.hand.push(game.mk('Chromeshell Crab'));
  game.castSpell('Chromeshell Crab',{free:true,note:'face down'});
  const saved=new Game(JSON.parse(JSON.stringify(game.s)),cards);
  vi.stubGlobal('fetch',vi.fn(async url=>Response.json({
    '/api/me':{signedIn:true,user:{name:'Sam'}},
    '/api/voice':{enabled:false},
    '/api/game':saved.publicView(),
  }[url]||{})));
  await import('../public/app.js');
  await vi.waitFor(()=>expect($('#table').classList.contains('hidden')).toBe(false));
  expect($('#humanZones h4').textContent).toBe('Lands 2');
  expect(document.querySelectorAll('#humanZones .chip')).toHaveLength(2);
  expect($('#agentZones').textContent).toContain('Face-down creature');
  expect($('#table').innerHTML).not.toContain('Chromeshell Crab');
});
