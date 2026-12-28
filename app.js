import { Car } from './car.js';

const $ = id => document.getElementById(id);
const STORE = 'technic-auto';
const SLIDERS = [
  ['slow', 'Snelheid traag', 10, 100, 5, '%'],
  ['fast', 'Snelheid snel', 10, 100, 5, '%'],
  ['touchSteer', 'Stuuruitslag scherm', 20, 97, 1, '%'],
  ['padSteer', 'Stuuruitslag joystick', 20, 97, 1, '%'],
  ['ramp', 'Zacht optrekken (0 = direct)', 0, 2.5, 0.25, ' s'],
  ['trim', 'Rechtuit bijstellen', -20, 20, 1, '']
];
const ACTIONS = {gas: 'Vooruit', reverse: 'Achteruit', gear: 'Traag / snel', stop: 'Stop'};
const DEFAULTS = {slow: 30, fast: 60, touchSteer: 70, padSteer: 50, ramp: 0, trim: 0,
  repeat: false, stickSteerOnly: true, buttons: {gas: 0, reverse: 1, gear: 2, stop: 3}};
const DEADZONE = 0.25;

function load(key, fallback){
  try{ return JSON.parse(localStorage.getItem(STORE + key)) ?? fallback; }catch{ return fallback; }
}
function save(key, value){
  try{ localStorage.setItem(STORE + key, JSON.stringify(value)); }catch{ /* privévenster */ }
}
const saved = load('.settings', {});
const settings = {...DEFAULTS, ...saved, buttons: {...DEFAULTS.buttons, ...saved.buttons}};
let route = load('.route', []);      // stappen [snelheid, stuur, seconden]

// --- rijden ---
const touch = {steer: 0, gas: 0};
const stick = {steer: 0, gas: 0};
let gear = 0;
let driving = false;
let locked = false;                  // na STOP pas weer rijden als het gas even los is
let mode = 'vrij', began = 0, recorded = [];

const car = new Car(nextCommand, onCar);

function manual(){
  const gas = touch.gas || stick.gas;
  if(!gas) locked = false;
  const speed = locked ? 0 : gas * (gear ? settings.fast : settings.slow);
  const steer = touch.steer ? touch.steer * settings.touchSteer : stick.steer * settings.padSteer;
  return [Math.round(speed), Math.round(steer)];
}

function nextCommand(){
  readPad();
  const [speed, steer] = manual();
  let now = (performance.now() - began) / 1000;
  if(mode === 'afspelen'){
    if(speed){ setMode('vrij'); return [speed, steer]; }    // zelf gas geven neemt over
    const total = route.reduce((sum, step) => sum + step[2], 0);
    if(!settings.repeat && now >= total){ setMode('vrij'); return [0, 0]; }
    now %= total;
    for(const step of route){
      if(now < step[2]) return [step[0], step[1]];
      now -= step[2];
    }
    return [0, 0];
  }
  if(mode === 'opname'){
    const last = recorded.at(-1);
    if(!last || last[1] !== speed || last[2] !== steer) recorded.push([now, speed, steer]);
  }
  return [speed, steer];
}

function setMode(next){
  if(mode === 'opname' && next !== 'opname') finishRecording();
  mode = next;
  began = performance.now();
  if(mode === 'opname') recorded = [];
  $('record').classList.toggle('on', mode === 'opname');
  $('record').lastElementChild.textContent = mode === 'opname' ? 'Klaar' : 'Opnemen';
  $('play').classList.toggle('on', mode === 'afspelen');
  $('play').lastElementChild.textContent = mode === 'afspelen' ? 'Ophouden' : 'Afspelen';
  $('play').disabled = !route.length || mode === 'opname';
  $('record').disabled = mode === 'afspelen';
}

function finishRecording(){
  const ends = [...recorded.slice(1), [(performance.now() - began) / 1000]];
  const steps = recorded.map(([start, speed, steer], i) => [speed, steer, Math.round((ends[i][0] - start) * 100) / 100])
    .filter(step => step[2] > 0);
  // stilstand voor het vertrek en na de aankomst weglaten
  const still = step => step && !step[0] && !step[1];
  while(still(steps[0])) steps.shift();
  while(still(steps.at(-1))) steps.pop();
  if(!steps.length){ toast('Niets opgenomen: er is niet gereden.'); return; }
  route = steps;
  save('.route', route);
  toast('Route opgenomen!');
}

function stop(){
  setMode('vrij');
  locked = true;
  car.halt();
  navigator.vibrate?.(40);
}

function letGo(){
  touch.steer = touch.gas = 0;
  document.querySelectorAll('.key.down').forEach(key => key.classList.remove('down'));
  for(const pad of document.querySelectorAll('.pad')) pad.dispatchEvent(new Event('letgo'));
}

// --- knoppen op het scherm: per vlak telt de plaats van de vinger, dus verschuiven mag ---
for(const pad of document.querySelectorAll('.pad')){
  let finger = null;
  const keys = [...pad.children];
  const set = event => {
    let chosen = null;
    if(event){
      const box = pad.getBoundingClientRect();
      const first = keys[0].getBoundingClientRect();
      const inFirst = pad.dataset.axis === 'x' ? event.clientX < first.right + 4 : event.clientY < first.bottom + 4;
      const near = event.clientX > box.left - 40 && event.clientX < box.right + 40 && event.clientY > box.top - 40 && event.clientY < box.bottom + 40;
      if(near) chosen = keys[inFirst ? 0 : 1];
    }
    for(const key of keys) key.classList.toggle('down', key === chosen);
    touch[pad.id] = chosen ? Number(chosen.dataset.dir) : 0;
  };
  pad.addEventListener('pointerdown', event => {
    if(finger !== null || event.button) return;
    finger = event.pointerId;
    pad.setPointerCapture(finger);
    set(event);
  });
  pad.addEventListener('pointermove', event => { if(event.pointerId === finger) set(event); });
  for(const type of ['pointerup', 'pointercancel', 'lostpointercapture'])
    pad.addEventListener(type, event => { if(event.pointerId === finger){ finger = null; set(null); } });
  pad.addEventListener('letgo', () => { finger = null; set(null); });
}
$('stop').addEventListener('pointerdown', stop);
$('stop').addEventListener('click', stop);

function setGear(value){
  gear = value;
  for(const button of $('gears').children) button.setAttribute('aria-pressed', Number(button.dataset.gear) === gear);
}
for(const button of $('gears').children) button.addEventListener('click', () => setGear(Number(button.dataset.gear)));
$('record').addEventListener('click', () => setMode(mode === 'opname' ? 'vrij' : 'opname'));
$('play').addEventListener('click', () => setMode(mode === 'afspelen' ? 'vrij' : 'afspelen'));

// --- toetsenbord ---
const KEYS = {ArrowLeft: ['steer', -1], ArrowRight: ['steer', 1], ArrowUp: ['gas', 1], ArrowDown: ['gas', -1]};
addEventListener('keydown', event => {
  if($('settings').open || !driving) return;
  if(event.code === 'Space'){ event.preventDefault(); if(!event.repeat) stop(); }
  else if(KEYS[event.key]){ event.preventDefault(); touch[KEYS[event.key][0]] = KEYS[event.key][1]; }
});
addEventListener('keyup', event => { if(KEYS[event.key]) touch[KEYS[event.key][0]] = 0; });

// --- joystick ---
let held = new Set();
let learning = null;

function currentPad(){
  const pads = [...(navigator.getGamepads?.() || [])].filter(pad => pad?.connected);
  return pads.find(pad => pad.axes.length >= 2 && pad.buttons.length) || null;
}
const digital = value => Math.abs(value || 0) < DEADZONE ? 0 : Math.max(-1, Math.min(1, value));

function readPad(){
  const pad = currentPad();
  $('pad-status').hidden = !pad;
  if(!pad){
    stick.steer = stick.gas = 0;
    held = new Set();
    return null;
  }
  const now = new Set(pad.buttons.flatMap((button, i) => button.pressed ? [i] : []));
  const fresh = [...now].filter(i => !held.has(i));
  held = now;
  if(learning){
    stick.steer = stick.gas = 0;
    if(fresh.length){
      // een knop doet maar één ding: bij dubbel gebruik wisselen
      const other = Object.keys(ACTIONS).find(action => settings.buttons[action] === fresh[0]);
      if(other) settings.buttons[other] = settings.buttons[learning];
      settings.buttons[learning] = fresh[0];
      learning = null;
      save('.settings', settings);
      showBindings();
    }
    return pad;
  }
  // sommige toestellen melden de richtingen als knoppen 12 tot 15
  const cross = i => pad.mapping === 'standard' && now.has(i) ? 1 : 0;
  stick.steer = digital(pad.axes[0]) || cross(15) - cross(14);
  const forward = -digital(pad.axes[1]) || cross(12) - cross(13);
  const {gas, reverse, gear: gearButton, stop: stopButton} = settings.buttons;
  stick.gas = (now.has(gas) ? 1 : 0) - (now.has(reverse) ? 1 : 0) || (settings.stickSteerOnly ? 0 : forward);
  if(driving && !$('settings').open){
    if(fresh.includes(gearButton)) setGear(1 - gear);
    if(fresh.includes(stopButton)) stop();
  }
  return pad;
}

function showBindings(){
  $('bindings').replaceChildren(...Object.entries(ACTIONS).map(([action, label]) => {
    const row = document.createElement('div');
    row.className = 'bind';
    const button = document.createElement('button');
    button.textContent = learning === action ? 'Druk op een knop…' : 'Knop ' + (settings.buttons[action] + 1);
    button.addEventListener('click', () => { learning = learning === action ? null : action; showBindings(); });
    row.append(label, button);
    return row;
  }));
}

// buiten het rijden de joystick blijven tonen
setInterval(() => {
  if($('settings').open || !driving){
    const pad = readPad();
    $('pad-info').textContent = pad
      ? `${pad.id} · stick ${pad.axes.slice(0, 2).map(axis => axis.toFixed(1)).join(' / ')} · ingedrukt: ${[...held].map(i => i + 1).join(', ') || 'niets'}`
      : 'Geen joystick gevonden. Druk op een knop van de joystick.';
  }
}, 60);

// --- instellingen ---
function showSettings(){
  $('sliders').replaceChildren(...SLIDERS.map(([key, label, min, max, step, unit]) => {
    const row = document.createElement('label');
    row.className = 'slider';
    const value = document.createElement('output');
    const input = Object.assign(document.createElement('input'), {type: 'range', min, max, step});
    input.value = settings[key];
    const show = () => { value.textContent = String(settings[key]).replace('.', ',') + unit; };
    input.addEventListener('input', () => { settings[key] = Number(input.value); show(); applySettings(); });
    show();
    row.append(label, value, input);
    return row;
  }));
  $('repeat').checked = settings.repeat;
  $('stick-steer-only').checked = settings.stickSteerOnly;
  showBindings();
}
function applySettings(){
  car.ramp = settings.ramp;
  car.trim = settings.trim;
  save('.settings', settings);
}
function openSettings(){
  stop();
  letGo();
  showSettings();
  $('disconnect').hidden = !driving;
  $('settings').showModal();
}
$('repeat').addEventListener('change', event => { settings.repeat = event.target.checked; applySettings(); });
$('stick-steer-only').addEventListener('change', event => { settings.stickSteerOnly = event.target.checked; applySettings(); });
$('defaults').addEventListener('click', () => {
  Object.assign(settings, structuredClone(DEFAULTS));
  applySettings();
  showSettings();
});
$('close-settings').addEventListener('click', () => $('settings').close());
$('settings').addEventListener('close', () => { learning = null; locked = true; });
$('open-settings').addEventListener('click', openSettings);
$('disconnect').addEventListener('click', () => { $('settings').close(); car.disconnect(); });

// even ingedrukt houden, zodat kinderen er niet per ongeluk in komen
let holdTimer = 0;
$('parents').addEventListener('pointerdown', () => { holdTimer = setTimeout(() => { holdTimer = 0; openSettings(); }, 1000); });
for(const type of ['pointerup', 'pointercancel', 'pointerleave'])
  $('parents').addEventListener(type, () => {
    if(!holdTimer) return;
    clearTimeout(holdTimer);
    holdTimer = 0;
    toast('Houd deze knop even ingedrukt.');
  });

// --- meldingen ---
const lines = [];
function log(text){
  lines.push(new Date().toTimeString().slice(0, 8) + '  ' + text);
  if(lines.length > 300) lines.shift();
  $('log').textContent = lines.join('\n');
  $('log').scrollTop = $('log').scrollHeight;
}
$('copy').addEventListener('click', async () => {
  try{ await navigator.clipboard.writeText(lines.join('\n')); toast('Gekopieerd.'); $('copy').textContent = 'Gekopieerd'; }
  catch{ getSelection().selectAllChildren($('log')); }
});
let toastTimer;
function toast(text){
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2200);
}

const PROBLEMS = {
  none: 'Geen auto gekozen. Staat de auto niet in de lijst? Druk op de groene knop, zet Bluetooth aan en controleer dat de LEGO-app en het Python-script gesloten zijn.',
  denied: 'Chrome mag Bluetooth niet gebruiken. Geef Chrome in de Android-instellingen toestemming voor "Apparaten in de buurt" (en op oudere toestellen voor Locatie).',
  refused: 'De auto is verbonden maar weigert te rijden. Verwijder "Technic Move" uit de Bluetooth-instellingen van dit toestel, zet de auto uit en weer aan, en probeer opnieuw.',
  failed: 'Verbinden lukt niet. Zet de auto uit en weer aan en probeer opnieuw. Blijft het mislukken: verwijder "Technic Move" uit de Bluetooth-instellingen en stuur het logboek door (Instellingen).'
};

function onCar(kind, value){
  if(kind === 'log') log(value);
  else if(kind === 'progress'){ $('progress').textContent = value; log(value); }
  else if(kind === 'battery'){
    $('battery').hidden = false;
    $('battery').textContent = `Batterij ${value}%`;
    $('battery').classList.toggle('low', value <= 20);
  }
  else if(kind === 'drive') showDrive();
  else if(kind === 'status') setStatus(value);
}

function showDrive(){
  $('meter').firstElementChild.style.transform = `scaleX(${Math.abs(car.output) / 100})`;
  for(const wheel of ['wheel-l', 'wheel-r']) $(wheel).style.transform = `rotate(${car.steer * 0.3}deg)`;
}

function setStatus(status){
  driving = status !== 'niet verbonden';
  $('status').textContent = {verbonden: 'Klaar om te rijden', oefenen: 'Oefenen zonder auto'}[status] || 'Niet verbonden';
  $('status').classList.toggle('on', status === 'verbonden');
  $('start').hidden = driving;
  if(driving){ locked = true; keepAwake(); }
  else{
    if($('settings').open) $('settings').close();
    $('battery').hidden = true;
    setMode('vrij');
    letGo();
    showDrive();
  }
}

// --- verbinden ---
function busy(on){
  $('connect').hidden = $('demo').hidden = $('steps').hidden = on;
  $('cancel').hidden = $('progress').hidden = !on;
}
$('connect').addEventListener('click', async () => {
  $('problem').hidden = true;
  $('progress').textContent = 'Kies "Technic Move" in de lijst.';
  busy(true);
  const problem = await car.connect();
  busy(false);
  if(problem){ $('problem').textContent = PROBLEMS[problem]; $('problem').hidden = false; }
});
$('cancel').addEventListener('click', () => { car.disconnect(); $('progress').textContent = 'Even geduld, netjes afsluiten…'; });
$('demo').addEventListener('click', () => { fullscreen(); car.practise(); });

async function fullscreen(){
  try{
    await document.documentElement.requestFullscreen({navigationUI: 'hide'});
    await screen.orientation.lock('landscape');
  }catch{ /* niet elk toestel laat dit toe */ }
}
// de keuzelijst van Chrome sluit het volledige scherm, dus pas bij de eerste aanraking na het verbinden
$('cockpit').addEventListener('pointerup', () => { if(driving && !document.fullscreenElement && !$('settings').open) fullscreen(); });

let wakeLock;
async function keepAwake(){
  try{ wakeLock = await navigator.wakeLock.request('screen'); }catch{ /* niet beschikbaar */ }
}
// stoppen zodra de pagina niet meer in beeld is
document.addEventListener('visibilitychange', () => {
  if(document.hidden){ stop(); letGo(); }
  else if(driving) keepAwake();
});
addEventListener('blur', () => { letGo(); });
addEventListener('pagehide', () => { stop(); car.disconnect(); });
addEventListener('contextmenu', event => event.preventDefault());

applySettings();
setMode('vrij');
showSettings();
log(navigator.userAgent);
if(!navigator.bluetooth){
  $('connect').disabled = true;
  $('problem').textContent = 'Deze browser kan geen Bluetooth gebruiken. Open deze pagina in Chrome op een Android-toestel of computer.';
  $('problem').hidden = false;
}
