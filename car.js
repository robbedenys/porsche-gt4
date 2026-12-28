// Bluetooth-verbinding met de Technic Move Hub (88019), via het rijprogramma op poort 0x36.
const SERVICE = '00001623-1212-efde-1623-785feabcd123';
const CHAR = '00001624-1212-efde-1623-785feabcd123';
const TICK = 50;
const BATTERY_INTERVAL = 30000;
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
    timer = setTimeout(() => reject(new Error(what + ' duurt te lang')), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

class Cancelled extends Error {}

export class Car {
  // next() levert [snelheid, stuur]; emit(soort, waarde) meldt status, log en batterij
  constructor(next, emit){
    this.next = next;
    this.emit = emit;
    this.ramp = 0;           // seconden om van 0 naar 100% op te trekken; 0 = direct (een ramp neemt de schok in de hub niet weg)
    this.trim = 0;
    this.output = 0;         // snelheid die nu echt naar de auto gaat
    this.steer = 0;
    this.busy = false;
    this.cancelled = false;
    this.received = this.received.bind(this);
  }

  halt(){ this.output = 0; }

  disconnect(){ this.cancelled = true; }

  soften(target, seconds){
    if(this.ramp <= 0){ this.output = target; return; }
    let step = 100 * seconds / this.ramp;
    if(this.output * target < 0) target = 0;      // eerst afremmen, dan pas de andere kant op
    if(Math.abs(target) < Math.abs(this.output)) step *= BRAKE_FACTOR;
    this.output += Math.max(-step, Math.min(step, target - this.output));
  }

  // Moet rechtstreeks vanuit een tik worden aangeroepen, anders toont Chrome de keuzelijst niet.
  async connect(){
    if(this.busy) return null;
    this.busy = true;
    this.cancelled = false;
    let problem = null;
    try{
      const device = await navigator.bluetooth.requestDevice({filters: [{services: [SERVICE]}]});
      this.emit('log', 'Gekozen: ' + (device.name || 'onbekende naam'));
      if(!await this.session(device)){
        this.emit('log', 'De auto weigert te rijden: netjes afsluiten en opnieuw proberen.');
        await sleep(3000);
        this.check();
        if(!await this.session(device)) problem = 'refused';
      }
    }catch(error){
      if(error instanceof Cancelled) this.emit('log', 'Geannuleerd.');
      else{
        this.emit('log', `Verbinding gestopt: ${error.name}: ${error.message}`);
        problem = error.name === 'NotFoundError' ? 'none' : error.name === 'NotAllowedError' || error.name === 'SecurityError' ? 'denied' : 'failed';
      }
    }
    this.busy = false;
    this.output = this.steer = 0;
    this.emit('status', 'niet verbonden');
    return problem;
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

  async write(data){
    if(this.char.writeValueWithResponse) await within(this.char.writeValueWithResponse(data), 5000, 'Versturen');
    else await within(this.char.writeValue(data), 5000, 'Versturen');
  }

  async wait(ready, ms){
    const end = performance.now() + ms;
    while(!ready() && performance.now() < end) await sleep(20);
    return ready();
  }

  // Eén verbinding, van openen tot netjes afsluiten; false als de auto weigert te rijden.
  async session(device){
    try{
      await this.open(device);
      this.check();
      if(!await this.startDriving()) return false;
      this.check();
      this.emit('status', 'verbonden');
      this.emit('log', 'Klaar om te rijden.');
      await this.drive(() => device.gatt.connected, data => this.write(data));
      if(!this.cancelled) this.emit('log', 'De auto heeft de verbinding verbroken.');
      return true;
    }finally{
      await this.endSession(device);
    }
  }

  async open(device){
    for(let attempt = 1; ; attempt++){
      this.check();
      this.emit('progress', attempt === 1 ? 'Verbinden…' : `Verbinden, poging ${attempt}…`);
      this.portReady = this.refused = false;
      this.driveState = this.lastError = null;
      try{
        const server = await within(device.gatt.connect(), 12000, 'Verbinden');
        const service = await within(server.getPrimaryService(SERVICE), 12000, 'Dienst zoeken');
        this.char = await within(service.getCharacteristic(CHAR), 12000, 'Kanaal zoeken');
        this.char.addEventListener('characteristicvaluechanged', this.received);
        // hier kan Android vragen om te koppelen, dus ruim de tijd geven
        await within(this.char.startNotifications(), 30000, 'Meldingen aanzetten');
        break;
      }catch(error){
        this.emit('log', `Poging ${attempt} mislukt: ${error.name}: ${error.message}`);
        this.release();
        device.gatt.disconnect();
        if(attempt === 4) throw error;
        await sleep(1500);
      }
    }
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
      await sleep(TICK);
    }
  }

  // De hub zelf laten afsluiten; anders rijdt hij de volgende keer niet.
  async endSession(device){
    if(device.gatt.connected && this.char){
      try{
        await this.write(command(0, 0));
        await this.write(END_SESSION);
      }catch(error){
        if(device.gatt.connected) this.emit('log', 'Afsluiten mislukt: ' + error.message);
      }
      const ended = await this.wait(() => !device.gatt.connected, 3000);
      this.emit('log', ended ? 'Netjes afgesloten.' : 'De auto sloot niet zelf af.');
    }
    this.release();
    device.gatt.disconnect();
  }

  release(){
    if(this.char) this.char.removeEventListener('characteristicvaluechanged', this.received);
    this.char = null;
  }
}
