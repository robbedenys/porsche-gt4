import { Car } from './car.js?v=6';

const $ = id => document.getElementById(id);
const STORE = 'technic-auto';
const VERSION = Number(new URL(import.meta.url).searchParams.get('v'));   // het nummer uit index.html
const SLIDERS = [
  ['slow', 'Snelheid traag', 10, 100, 5, '%'],
  ['fast', 'Snelheid snel', 10, 100, 5, '%'],
  ['touchSteer', 'Stuuruitslag scherm', 20, 97, 1, '%'],
  ['padSteer', 'Stuuruitslag joystick', 20, 97, 1, '%'],
  ['ramp', 'Zacht optrekken (0 = direct)', 0, 2.5, 0.25, ' s'],
  ['trim', 'Rechtuit bijstellen', -20, 20, 1, '']
];
const ACTIONS = {gas: 'Vooruit', reverse: 'Achteruit', gear: 'Traag / snel', stop: 'Stop'};
const LAYOUTS = {
  keys: {name: 'Knoppen', text: 'Pijlen links, gas rechts', left: 'steer', right: 'gas'},
  wheel: {name: 'Stuurwiel', text: 'Draaien aan het stuur, gas met knoppen', left: 'wheel', right: 'gas'},
  wheelLever: {name: 'Stuurwiel en gashendel', text: 'Draaien, en beetje of veel gas geven', left: 'wheel', right: 'lever'},
  stick: {name: 'Stick', text: 'Beetje of veel sturen, gas met knoppen', left: 'stick', right: 'gas'},
  lever: {name: 'Stick en gashendel', text: 'Ook beetje of veel gas geven', left: 'stick', right: 'lever'},
  single: {name: 'Eén stick', text: 'Sturen en gas met één duim', left: 'stick'},
  cross: {name: 'Kruis', text: 'Vier richtingen met één duim', left: 'cross'},
  tilt: {name: 'Kantelen', text: 'Het toestel is het stuur, gas met knoppen', left: 'tilt', right: 'gas'},
  tiltLever: {name: 'Kantelen en gashendel', text: 'Het toestel is het stuur, hendel voor beetje of veel gas', left: 'tilt', right: 'lever'}
};
const DEFAULTS = {layout: 'keys', swap: false, slow: 30, fast: 60, touchSteer: 70, padSteer: 50, ramp: 0, trim: 0,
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
car.unclean = load('.unclean', false);
car.paired = load('.unclean', null) !== null;

function manual(){
  const gas = touch.gas || stick.gas;
  if(!gas) locked = false;
  const speed = locked ? 0 : gas * (gear ? settings.fast : settings.slow);
  const turn = touch.steer || (touch.gas || $('lever').classList.contains('held') ? tiltSteer() : 0);
  const steer = turn ? turn * settings.touchSteer : stick.steer * settings.padSteer;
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
  for(const pad of document.querySelectorAll('.control')) pad.dispatchEvent(new Event('letgo'));
}

// --- bediening op het scherm ---
// Volgt één vinger per vlak: move(event, true bij het neerzetten), en move(null) bij het loslaten.
function follow(pad, move){
  let finger = null;
  const release = () => { finger = null; move(null); };
  pad.classList.add('control');
  pad.addEventListener('pointerdown', event => {
    if(finger !== null || event.button) return;
    finger = event.pointerId;
    pad.setPointerCapture(finger);
    move(event, true);
  });
  pad.addEventListener('pointermove', event => { if(event.pointerId === finger) move(event, false); });
  for(const type of ['pointerup', 'pointercancel', 'lostpointercapture'])
    pad.addEventListener(type, event => { if(event.pointerId === finger) release(); });
  pad.addEventListener('letgo', release);
}
const limit = value => Math.max(-1, Math.min(1, value));
// rond het midden niets doen, daarna vanaf nul oplopen
const soft = (value, dead) => Math.abs(value) < dead ? 0 : limit((value - Math.sign(value) * dead) / (1 - dead));
// plaats van de vinger tegenover het midden, 1 = de rand van de grootste cirkel in het vlak
function offset(pad, event){
  const box = pad.getBoundingClientRect();
  const radius = Math.min(box.width, box.height) / 2;
  return [(event.clientX - box.left - box.width / 2) / radius, (event.clientY - box.top - box.height / 2) / radius];
}

// knoppen: de plaats van de vinger telt, dus verschuiven mag
for(const pad of document.querySelectorAll('.pad')){
  const keys = [...pad.children];
  follow(pad, event => {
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
  });
}

// stuurwiel: vastpakken waar je wil en draaien; loslaten zet het recht
const WHEEL_TURN = 90;               // graden tot volle uitslag
let turned = 0, grip = 0;
follow($('wheel'), (event, down) => {
  $('wheel').classList.toggle('held', Boolean(event));
  if(!event) turned = 0;
  else{
    const [x, y] = offset($('wheel'), event);
    const angle = Math.atan2(y, x) * 180 / Math.PI;
    // vlak bij de naaf springt de hoek alle kanten op
    if(!down && Math.hypot(x, y) > 0.2) turned += ((angle - grip + 540) % 360) - 180;
    turned = Math.max(-WHEEL_TURN, Math.min(WHEEL_TURN, turned));
    grip = angle;
  }
  $('wheel').firstElementChild.style.transform = `rotate(${turned}deg)`;
  touch.steer = soft(turned / WHEEL_TURN, 0.05);
});

// stick: stuurt, en geeft ook gas als er geen aparte gasbediening is
const STICK_TRAVEL = 0.6;
follow($('stick'), event => {
  let [x, y] = event ? offset($('stick'), event).map(value => value / STICK_TRAVEL) : [0, 0];
  const length = Math.max(1, Math.hypot(x, y));
  x /= length;
  y /= length;
  if(layout().right) y = 0;
  $('stick').classList.toggle('held', Boolean(event));
  $('stick').firstElementChild.style.translate = `${x * STICK_TRAVEL * 50}cqmin ${y * STICK_TRAVEL * 50}cqmin`;
  // schuin vooruit moet ook bijna vol gas en volle uitslag geven
  touch.steer = soft(limit(x * 1.2), 0.15);
  if(!layout().right) touch.gas = soft(limit(-y * 1.2), 0.15);
});

// kruis: vier richtingen, schuin is twee tegelijk
follow($('cross'), event => {
  let steer = 0, gas = 0;
  if(event){
    const [x, y] = offset($('cross'), event);
    const length = Math.hypot(x, y);
    if(length > 0.15){
      if(Math.abs(x) / length > 0.38) steer = Math.sign(x);
      if(Math.abs(y) / length > 0.38) gas = -Math.sign(y);
    }
  }
  const on = {up: gas > 0, down: gas < 0, left: steer < 0, right: steer > 0};
  for(const arm of $('cross').querySelectorAll('[data-arm]')) arm.classList.toggle('down', on[arm.dataset.arm]);
  touch.steer = steer;
  touch.gas = gas;
});

// gashendel: hoe verder geschoven, hoe sneller
follow($('lever'), event => {
  let push = 0;
  if(event){
    const box = $('lever').getBoundingClientRect();
    push = limit((box.top + box.height / 2 - event.clientY) / (box.height * 0.36));
  }
  $('lever').classList.toggle('held', Boolean(event));
  $('lever').lastElementChild.style.translate = `0 ${-push * 36}cqh`;
  touch.gas = soft(push, 0.12);
});

// kantelen: het toestel als stuur; stuurt alleen terwijl er gas is, zodat neerleggen niets doet
const TILT_FULL = 30;                // graden tot volle uitslag
let tilt = 0, tiltSeen = false;
addEventListener('devicemotion', event => {
  const {x, y, z} = event.accelerationIncludingGravity || {};
  if(x == null || layout().left !== 'tilt') return;
  const turn = (screen.orientation?.angle || 0) * Math.PI / 180;
  const side = (x * Math.cos(turn) - y * Math.sin(turn)) / (Math.hypot(x, y, z) || 1);
  tilt += (-Math.asin(limit(side)) * 180 / Math.PI - tilt) * 0.35;
  $('tilt').firstElementChild.style.transform = `rotate(${tilt}deg)`;
  if(!tiltSeen){ tiltSeen = true; showTiltText(); }
});
const tiltSteer = () => layout().left === 'tilt' ? soft(limit(tilt / TILT_FULL), 0.1) : 0;
function showTiltText(){
  $('tilt-text').textContent = tiltSeen ? 'Draai het toestel als een stuur' : 'Geen kantelsensor gevonden op dit toestel';
}

// --- keuze van de besturing ---
function layout(){ return LAYOUTS[settings.layout] || LAYOUTS.keys; }

function showLayout(){
  const {left, right} = layout();
  letGo();
  tilt = 0;
  for(const control of document.querySelectorAll('.control, #tilt')) control.hidden = control.id !== left && control.id !== right;
  $('right').hidden = !right;
  $('cockpit').classList.toggle('single', !right);
  $('cockpit').classList.toggle('swap', settings.swap);
  $('swap').checked = settings.swap;
  if(left === 'tilt'){
    $('tilt-text').textContent = '';
    setTimeout(showTiltText, 1000);
  }
  $('layouts').replaceChildren(...Object.entries(LAYOUTS).map(([key, {name, text}]) => {
    const button = document.createElement('button');
    const title = document.createElement('b');
    title.textContent = name;
    const about = document.createElement('span');
    about.textContent = text;
    button.append(title, about);
    button.dataset.layout = key;
    button.setAttribute('aria-pressed', layout() === LAYOUTS[key]);
    button.addEventListener('click', () => {
      settings.layout = key;
      save('.settings', settings);
      showLayout();
      $('controls').close();
    });
    return button;
  }));
}
$('open-controls').addEventListener('click', () => { stop(); letGo(); $('controls').showModal(); });
$('close-controls').addEventListener('click', () => $('controls').close());
$('controls').addEventListener('close', () => { locked = true; });
$('swap').addEventListener('change', event => { settings.swap = event.target.checked; save('.settings', settings); showLayout(); });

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
  if(document.querySelector('dialog[open]') || !driving) return;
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
  if(driving && !document.querySelector('dialog[open]')){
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
  showLayout();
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
  none: 'Geen auto gekozen. Staat de auto niet in de lijst? Druk op de groene knop, zet Bluetooth aan en controleer dat de LEGO-app en het Python-script gesloten zijn. Helpt dat niet, zet de auto dan uit en weer aan.',
  denied: 'Chrome mag Bluetooth niet gebruiken. Geef Chrome in de Android-instellingen toestemming voor "Apparaten in de buurt" (en op oudere toestellen voor Locatie).',
  refused: 'De auto is verbonden maar weigert te rijden. Verwijder "Technic Move" uit de Bluetooth-instellingen van dit toestel, zet de auto uit en weer aan, en probeer opnieuw.',
  lost: 'De auto is niet meer te bereiken. Druk op de groene knop van de auto (of zet hem uit en weer aan) en tik op Opnieuw verbinden.',
  pairing: 'De auto antwoordt, maar het koppelen lukt niet. Sluit de LEGO-app op alle toestellen, zet de auto uit, wacht 5 tellen, zet hem weer aan en tik opnieuw op Verbinden.',
  failed: 'Verbinden lukt niet. Zet de auto uit en weer aan en probeer opnieuw. Blijft het mislukken: verwijder "Technic Move" uit de Bluetooth-instellingen en stuur het logboek door (Instellingen).'
};

function onCar(kind, value){
  if(kind === 'log') log(value);
  else if(kind === 'progress'){ showProgress(value); log(value); }
  else if(kind === 'step') $('step').textContent = value;
  else if(kind === 'battery'){
    $('battery').hidden = false;
    $('battery').textContent = `Batterij ${value}%`;
    $('battery').classList.toggle('low', value <= 20);
  }
  else if(kind === 'unclean') save('.unclean', value);
  else if(kind === 'drive') showDrive();
  else if(kind === 'pairing') showStuck('Het koppelen loopt vast. Zet de auto uit en weer aan, de telefoon blijft intussen proberen.');
  else if(kind === 'waiting') countSeconds();
  else if(kind === 'status') setStatus(value);
}

function showDrive(){
  $('meter').firstElementChild.style.transform = `scaleX(${Math.abs(car.output) / 100})`;
  for(const wheel of ['wheel-l', 'wheel-r']) $(wheel).style.transform = `rotate(${car.steer * 0.3}deg)`;
}

function setStatus(status){
  driving = status === 'verbonden' || status === 'oefenen';
  const again = status === 'herverbinden';
  $('start-title').textContent = again ? 'Even opnieuw verbinden' : 'Klaar om te racen?';
  if(again) navigator.vibrate?.(200);
  $('status').textContent = {verbonden: 'Klaar om te rijden', oefenen: 'Oefenen zonder auto', herverbinden: 'Opnieuw verbinden…'}[status] || 'Niet verbonden';
  $('status').classList.toggle('on', status === 'verbonden');
  $('start').hidden = driving;
  if(driving){ locked = true; keepAwake(); }
  else{
    document.querySelector('dialog[open]')?.close();
    $('battery').hidden = true;
    setMode('vrij');
    letGo();
    showDrive();
  }
}

// --- verbinden ---
const STUCK_AFTER = 25;      // een gewone start duurt ongeveer 10 s, met herstel ongeveer 20 s
let busyTimer;
function showProgress(text){ $('progress').textContent = text; $('step').textContent = ''; }
function showStuck(text){ $('stuck').textContent = text; $('stuck').hidden = false; }
function busy(on){
  $('connect').hidden = $('demo').hidden = $('steps').hidden = on;
  $('cancel').hidden = $('progress').hidden = $('progress-detail').hidden = !on;
  clearInterval(busyTimer);
  $('stuck').hidden = true;
  $('connect').textContent = car.device ? 'Opnieuw verbinden' : 'Verbinden';
  $('other').hidden = on || !car.device;
}
// pas tellen zodra er echt verbonden wordt, niet terwijl de keuzelijst openstaat
function countSeconds(){
  const start = performance.now();
  $('stuck').hidden = true;
  const show = () => {
    const seconds = Math.floor((performance.now() - start) / 1000);
    $('seconds').textContent = `${seconds} s`;
    if(seconds >= STUCK_AFTER && $('stuck').hidden) showStuck('Dit duurt lang. Brandt het lampje vast wit? Zet de auto uit en weer aan.');
  };
  clearInterval(busyTimer);
  show();
  busyTimer = setInterval(show, 1000);
}
async function connect(choose){
  $('problem').hidden = true;
  showProgress(choose || !car.device ? 'Kies "Technic Move" in de lijst.' : 'Verbinden…');
  busy(true);
  const problem = await car.connect(choose);
  busy(false);
  if(problem){ $('problem').textContent = PROBLEMS[problem]; $('problem').hidden = false; }
}
$('connect').addEventListener('click', () => connect(false));
$('other').addEventListener('click', () => connect(true));
$('cancel').addEventListener('click', () => { car.disconnect(); showProgress('Even geduld, netjes afsluiten…'); });
$('demo').addEventListener('click', () => { fullscreen(); car.practise(); });

async function fullscreen(){
  try{
    await document.documentElement.requestFullscreen({navigationUI: 'hide'});
    await screen.orientation.lock('landscape');
  }catch{ /* niet elk toestel laat dit toe */ }
}
// de keuzelijst van Chrome sluit het volledige scherm, dus pas bij de eerste aanraking na het verbinden
$('cockpit').addEventListener('pointerup', () => { if(driving && !document.fullscreenElement && !document.querySelector('dialog[open]')) fullscreen(); });

let wakeLock;
async function keepAwake(){
  try{ wakeLock = await navigator.wakeLock.request('screen'); }catch{ /* niet beschikbaar */ }
}
for(const place of document.querySelectorAll('.version')) place.textContent = `Versie ${VERSION}`;
// de gsm onthoudt de pagina tot 10 minuten; kijk daarom zelf of er een nieuwere online staat
async function checkUpdate(){
  try{
    const page = await (await fetch(location.pathname, {cache: 'no-store'})).text();
    const latest = Number(page.match(/app\.js\?v=(\d+)/)[1]);
    $('update').textContent = `Nieuwe versie ${latest} laden`;
    $('update').onclick = () => location.replace(`${location.pathname}?v=${latest}`);
    $('update').hidden = latest <= VERSION;
  }catch{ /* geen internet: gewoon verder met deze versie */ }
}
checkUpdate();

// stoppen zodra de pagina niet meer in beeld is; blijft ze weg, dan netjes afsluiten voor Android ze bevriest
const AWAY = 4000;
let awayTimer;
document.addEventListener('visibilitychange', () => {
  clearTimeout(awayTimer);
  if(document.hidden){
    stop();
    letGo();
    awayTimer = setTimeout(() => car.park(), AWAY);
  }else{
    car.resume();
    if(!driving) checkUpdate();
    if(driving) keepAwake();
  }
});
document.addEventListener('freeze', () => car.park());
addEventListener('blur', () => { letGo(); });
addEventListener('pagehide', () => { stop(); car.disconnect(); });
addEventListener('contextmenu', event => event.preventDefault());

applySettings();
showLayout();
setMode('vrij');
showSettings();
log(`Versie ${VERSION}, ${navigator.userAgent}`);
if(!navigator.bluetooth){
  $('connect').disabled = true;
  $('problem').textContent = 'Deze browser kan geen Bluetooth gebruiken. Open deze pagina in Chrome op een Android-toestel of computer.';
  $('problem').hidden = false;
}
