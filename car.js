// Bluetooth-verbinding met de Technic Move Hub (88019), via het rijprogramma op poort 0x36.
const SERVICE = '00001623-1212-efde-1623-785feabcd123';
const CHAR = '00001624-1212-efde-1623-785feabcd123';
const TICK = 50;
const BATTERY_INTERVAL = 30000;
const RECONNECT_TIME = 90000;
const WRITE_STALL = 3000;    // zo lang geen antwoord: de verbinding is dood, ook al zegt Chrome van niet
const WRITE_FAILING = 2000;  // zo lang mogen opdrachten na elkaar mislukken
const STEP_TIMES = [6000, 10000, 12000];     // per poging: liever snel opnieuw dan lang wachten op een vastgelopen stap
const PAIR_TIME = 30000;     // Android kan vragen om te koppelen, dus ruim de tijd geven
const REPAIR_TIME = 15000;   // eerste poging bij een auto die al eens gekoppeld was
const PAIR_REST = 5000;      // na mislukt koppelen moeten auto en telefoon elkaar eerst loslaten
const PAIR_RETRY = 90000;    // zo lang blijven proberen, zodat de auto intussen uit en weer aan kan
const BRAKE_FACTOR = 2;      // afremmen gaat zoveel keer sneller dan optrekken

const bytes = text => Uint8Array.from(text.match(/../g), pair => parseInt(pair, 16));
const DRIVE_SUBSCRIBE = bytes('0a004136000100000001');
const DRIVE_STATE = bytes('0500213600');
const DRIVE_STOP = bytes('0a008136115100000000');
const DRIVE_START = bytes('0800813611510001');
const DRIVE_ARM = bytes('090081361151000401');
const DRIVE_STATES = {'1,0': 'actief', '3,1': 'actief', '2,0': 'stopt', '0,1': 'gestopt'};
const BATTERY = bytes('0500010605');
const END_SESSION = bytes('04000202');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clamp = (value, limit) => Math.max(-limit, Math.min(limit, Math.round(value)));
const hex = data => Array.from(data, b => b.toString(16).padStart(2, '0')).join(' ');

function command(speed, steer, mode = 0){
  return Uint8Array.of(0x0d, 0, 0x81, 0x36, 0x11, 0x51, 0, 3, 0, clamp(speed, 100), clamp(steer, 97), mode, 0);
}

function within(promise, ms, what){
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Stalled(what + ' duurt te lang')), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

class Cancelled extends Error {}
class Stalled extends Error {}

export class Car {
  // next() levert [snelheid, stuur]; emit(soort, waarde) meldt status, log en batterij
  constructor(next, emit){
    this.next = next;
    this.emit = emit;
    this.ramp = 0;           // seconden om van 0 naar 100% op te trekken; 0 = direct (een ramp neemt de schok in de hub niet weg)
    this.trim = 0;
    this.output = 0;         // snelheid die nu echt naar de auto gaat
    this.steer = 0;
    this.device = null;
    this.driven = false;     // al gereden met deze auto
    this.unclean = false;    // vorige sessie niet netjes afgesloten
    this.paired = false;     // ooit al verbonden, dus Android vraagt normaal niet meer om te koppelen
    this.parked = false;
    this.busy = false;
    this.cancelled = false;
    this.wake = () => {};
    this.received = this.received.bind(this);
  }

  halt(){ this.output = 0; }

  disconnect(){
    this.cancelled = true;
    this.wake();
    if(this.opening) this.device.gatt.disconnect();
  }

  // Netjes afsluiten zolang de pagina weg is; na resume() vanzelf weer verbinden.
  park(){ this.parked = true; this.wake(); }
  resume(){ this.parked = false; this.wake(); }

  // wachten, maar meteen verder bij annuleren of pauzeren
  async pause(ms){
    await new Promise(resolve => { this.wake = resolve; setTimeout(resolve, ms); });
    this.check();
  }

  soften(target, seconds){
    if(this.ramp <= 0){ this.output = target; return; }
    let step = 100 * seconds / this.ramp;
    if(this.output * target < 0) target = 0;      // eerst afremmen, dan pas de andere kant op
    if(Math.abs(target) < Math.abs(this.output)) step *= BRAKE_FACTOR;
    this.output += Math.max(-step, Math.min(step, target - this.output));
  }

  // Zonder bekende auto, of met choose, komt de keuzelijst van Chrome; die mag alleen rechtstreeks vanuit een tik.
  async connect(choose = false){
    if(this.busy) return null;
    this.busy = true;
    this.cancelled = this.parked = false;
    let problem = null;
    try{
      if(choose || !this.device) await this.pick();
      problem = await this.keepConnected();
    }catch(error){
      if(error instanceof Cancelled) this.emit('log', 'Geannuleerd.');
      else{
        this.emit('log', `Verbinding gestopt: ${error.name}: ${error.message}`);
        problem = error.problem || (this.driven ? 'lost' : 'failed');
      }
    }
    this.busy = false;
    this.output = this.steer = 0;
    this.emit('status', 'niet verbonden');
    return problem;
  }

  async pick(){
    try{
      this.device = await navigator.bluetooth.requestDevice({filters: [{services: [SERVICE]}]});
    }catch(error){
      error.problem = {NotFoundError: 'none', NotAllowedError: 'denied', SecurityError: 'denied'}[error.name];
      throw error;
    }
    this.driven = false;
    this.emit('log', 'Gekozen: ' + (this.device.name || 'onbekende naam'));
  }

  // Blijft herverbinden met dezelfde auto tot er geannuleerd wordt of hij te lang onbereikbaar is.
  async keepConnected(){
    let refusals = 0;
    this.deadline = 0;
    this.emit('waiting');
    for(;;){
      this.check();
      let result;
      try{
        if(this.unclean) await this.recover();
        result = await this.session();
      }catch(error){
        if(error instanceof Cancelled || performance.now() >= this.deadline) throw error;
        this.emit('log', `Herverbinden mislukt: ${error.name}: ${error.message}`);
        await this.pause(1500);
        continue;
      }
      this.check();
      if(result === 'geweigerd'){
        if(++refusals === 2) return 'refused';
        this.emit('log', 'De auto weigert te rijden: netjes afsluiten en opnieuw proberen.');
        await this.pause(3000);
        continue;
      }
      refusals = 0;
      this.output = this.steer = 0;
      this.emit('status', 'herverbinden');
      this.emit('waiting');
      if(this.parked){
        this.emit('progress', 'Even gepauzeerd…');
        while(this.parked && !this.cancelled) await this.pause(500);
      }
      this.deadline = performance.now() + RECONNECT_TIME;
      await this.pause(1000);
    }
  }

  // Een sessie die niet netjes eindigde eerst afsluiten, anders bevestigt de hub alles zonder te rijden.
  async recover(){
    this.emit('log', 'Vorige sessie was niet netjes afgesloten: eerst herstellen.');
    try{ await this.open(); }
    finally{ await this.endSession(); }
    this.unclean = false;
    await this.pause(3000);
  }

  async practise(){
    if(this.busy) return;
    this.busy = true;
    this.cancelled = false;
    this.emit('status', 'oefenen');
    await this.drive(() => true, async () => {});
    this.busy = false;
    this.output = this.steer = 0;
    this.emit('status', 'niet verbonden');
  }

  check(){ if(this.cancelled) throw new Cancelled(); }

  received(event){
    const view = event.target.value;
    const data = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    if(data[2] === 0x01 && data[3] === 0x06 && data.length >= 6) this.emit('battery', data[5]);
    else if(data[2] === 0x04 && data[3] === 0x36 && data[4] === 0x01) this.portReady = true;
    else if(data[2] === 0x45 && data[3] === 0x36 && data.length >= 6)
      this.driveState = DRIVE_STATES[[data[4], data[5]]] || hex(data.slice(4, 6));
    else if(data[2] === 0x05){
      if(data[3] === 0x81 && data[4] === 0x05) this.refused = true;
      const text = hex(data);
      if(text !== this.lastError) this.emit('log', 'Foutmelding van de auto: ' + text);
      this.lastError = text;
    }
  }

  async write(data, ms = 5000){
    const sent = this.char.writeValueWithResponse ? this.char.writeValueWithResponse(data) : this.char.writeValue(data);
    await within(sent, ms, 'Versturen');
  }

  // Eén mislukte opdracht is geen ramp: 50 ms later volgt toch een verse.
  async writeDriving(data){
    try{
      await this.write(data, WRITE_STALL);
      this.failingSince = 0;
    }catch(error){
      const now = performance.now();
      if(!this.failingSince){
        this.failingSince = now;
        this.emit('log', `Opdracht mislukt: ${error.name}: ${error.message}`);
      }
      if(error instanceof Stalled || !this.device.gatt.connected || now - this.failingSince > WRITE_FAILING) throw error;
    }
  }

  async wait(ready, ms){
    const end = performance.now() + ms;
    while(!ready() && performance.now() < end) await sleep(20);
    return ready();
  }

  // Eén verbinding, van openen tot netjes afsluiten; geeft 'geweigerd', 'weggevallen' of 'gestopt'.
  async session(){
    const {gatt} = this.device;
    try{
      await this.open();
      await this.portReported();
      this.check();
      if(!await this.startDriving()) return 'geweigerd';
      this.check();
      this.emit('status', 'verbonden');
      this.emit('log', 'Klaar om te rijden.');
      this.driven = true;
      this.failingSince = 0;
      try{ await this.drive(() => gatt.connected && !this.parked, data => this.writeDriving(data)); }
      catch(error){
        this.lost = error instanceof Stalled;
        this.emit('log', `Rijden gestopt: ${error.name}: ${error.message}`);
      }
      if(this.cancelled || this.parked) return 'gestopt';
      this.emit('log', 'Verbinding weggevallen' + (this.lost ? ': de auto antwoordt niet meer.' : '.'));
      return 'weggevallen';
    }finally{
      await this.endSession();
    }
  }

  // een onderdeel van het verbinden: tonen, bewaken en de duur in het logboek zetten
  async step(what, promise, ms){
    this.emit('step', what);
    const start = performance.now();
    const result = await within(promise, ms, what);
    this.emit('log', `${what}: ${((performance.now() - start) / 1000).toFixed(1)} s`);
    return result;
  }

  async open(){
    const {gatt} = this.device;
    this.lost = false;
    let pairFailures = 0;
    for(let attempt = 1; ; attempt++){
      this.check();
      const ms = STEP_TIMES[Math.min(attempt, STEP_TIMES.length) - 1];
      this.emit('progress', (this.driven ? 'Opnieuw verbinden' : 'Verbinden') + (attempt === 1 ? '…' : `, poging ${attempt}…`));
      this.portReady = this.refused = false;
      this.driveState = this.lastError = null;
      this.opening = true;
      let pairing = false;
      try{
        const server = await this.step('Auto zoeken', gatt.connect(), ms);
        const service = await this.step('Gegevens ophalen', server.getPrimaryService(SERVICE), ms);
        this.char = await this.step('Kanaal openen', service.getCharacteristic(CHAR), ms);
        this.char.addEventListener('characteristicvaluechanged', this.received);
        pairing = true;
        const time = this.paired && attempt === 1 ? REPAIR_TIME : PAIR_TIME;
        // om de andere keer met een onschuldige vraag beginnen: ook die laat Android koppelen
        if(pairFailures % 2) await this.step('Koppelen via een vraag', this.write(BATTERY, time), time);
        await this.step('Koppelen', this.char.startNotifications(), time);
        this.paired = true;
        this.setUnclean(true);
        return;
      }catch(error){
        this.emit('log', `Poging ${attempt} mislukt: ${error.name}: ${error.message}`);
        this.release();
        gatt.disconnect();
        this.check();
        if(pairing){
          if(++pairFailures === 1) this.deadline = Math.max(this.deadline, performance.now() + PAIR_RETRY);
          this.emit('pairing');
          if(!this.driven) error.problem = 'pairing';
        }
        if(attempt >= 4 && performance.now() >= this.deadline) throw error;
      }finally{ this.opening = false; }
      await this.pause(pairing ? PAIR_REST : 1500);
    }
  }

  setUnclean(value){
    this.unclean = value;
    this.emit('unclean', value);
  }

  async portReported(){
    // vóór deze melding bevestigt de hub rijcommando's zonder ze uit te voeren
    const ready = await this.wait(() => this.portReady, 3000);
    this.emit('log', 'Verbonden; rijpoort ' + (ready ? 'gemeld.' : 'niet gemeld.'));
    await sleep(500);
  }

  async startDriving(){
    this.emit('progress', 'Auto starten…');
    await this.write(DRIVE_SUBSCRIBE);
    await this.write(DRIVE_STATE);
    await this.wait(() => this.driveState, 1000);
    this.emit('log', `Rijprogramma: ${this.driveState || 'onbekend'}.`);
    if(this.driveState && this.driveState !== 'actief'){
      await this.write(DRIVE_STOP);
      await this.wait(() => this.driveState === 'gestopt', 2000);
      await this.write(DRIVE_START);
      await this.wait(() => this.driveState === 'actief', 2000);
      this.emit('log', `Rijprogramma na herstart: ${this.driveState}.`);
    }
    await this.write(DRIVE_ARM);
    await sleep(500);
    this.check();
    this.emit('progress', 'Het stuur wordt recht gezet, de wielen bewegen even…');
    // tussendoor niets sturen, anders breekt de kalibratie af
    for(const [mode, ms] of [[0x10, 1600], [0x08, 2600]]){
      await this.write(command(0, 0, mode));
      await sleep(ms);
    }
    return !this.refused;
  }

  async drive(alive, write){
    let nextBattery = 0, previous = performance.now();
    this.output = 0;
    while(alive() && !this.cancelled){
      const now = performance.now();
      if(now >= nextBattery){
        await write(BATTERY);
        nextBattery = now + BATTERY_INTERVAL;
      }
      const [speed, steer] = this.next();
      // na een hapering in de verbinding geen grote sprong maken
      this.soften(speed, Math.min((now - previous) / 1000, 0.15));
      previous = now;
      this.steer = steer;
      this.emit('drive');
      await write(command(this.output, steer + this.trim));
      await new Promise(resolve => { this.wake = resolve; setTimeout(resolve, TICK); });
    }
  }

  // De hub zelf laten afsluiten; anders rijdt hij de volgende keer niet.
  async endSession(){
    const {gatt} = this.device;
    // op een dode verbinding komt er niets meer door: meteen loslaten
    if(gatt.connected && this.char && !this.lost){
      let asked = false;
      for(let attempt = 1; attempt <= 3 && gatt.connected && !asked; attempt++){
        try{
          await this.write(command(0, 0), WRITE_STALL);
          // de hub kan al weg zijn voor hij dit bevestigt
          await this.write(END_SESSION, WRITE_STALL).catch(error => { if(gatt.connected) throw error; });
          asked = true;
        }catch(error){
          this.emit('log', 'Afsluiten mislukt: ' + error.message);
          await sleep(200);
        }
      }
      const ended = asked && await this.wait(() => !gatt.connected, 3000);
      if(ended) this.setUnclean(false);
      this.emit('log', ended ? 'Netjes afgesloten.' : 'De auto sloot niet zelf af.');
    }
    this.release();
    gatt.disconnect();
  }

  release(){
    if(this.char) this.char.removeEventListener('characteristicvaluechanged', this.received);
    this.char = null;
  }
}
