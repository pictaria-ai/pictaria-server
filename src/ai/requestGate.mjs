import { AiConnectionPaused } from './connections.mjs';
import { aiBackendKey } from './providerLimits.mjs';
import { AiSchedulingCancelled } from './scheduler.mjs';

// When the first requests after a recovery are refused again, this many times
// in a row, the number is too high for this provider.
export const MAX_REFUSED_BURSTS = 3;

// Every request of an Enrich run that may have several open at once goes
// through here. Such a run holds one scheduler turn and one connection ticket
// for all its open requests. A run with a limit of 1 does not use this.
//
// A connection problem is stored at once and nothing new is sent. The open
// requests finish and the ticket goes back. After a short rate limit there is
// one wait for everyone, and then one request alone tests the connection. That
// request, and every request after a step down to one at a time, is an
// ordinary single request through AiConnections.run().
export class RequestGate {
  #queue = []; // photos that wait to send
  #turn = null; // the scheduler turn in use
  #timer = null; // the shared wait
  #announced = null;
  #closed = false;
  #photos = 0;
  #answered = 0; // since the last shared wait
  #refusedBursts = 0;

  constructor({ session, connections, provider, limit, waitCapMs, isOverload,
    onWait = () => {}, onStepDown = () => {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { session, connections, provider, limit, waitCapMs, isOverload, onWait, onStepDown, setTimer, clearTimer });
    this.problem = null; // the connection problem as last stored
    this.cause = null; // the answer that ended the run
    this.fault = null; // an error of our own, such as a failed database write
    this.peak = 0;
  }

  get open() { return this.#turn?.active ?? 0; }
  get steppedDown() { return this.#refusedBursts >= MAX_REFUSED_BURSTS; }

  // One seat per photo, in the order the run picked them. It stands in for the
  // scheduler session and the connection guard that a single request uses.
  seat() {
    const seat = { order: this.#photos++, refused: false, problem: null, waits: false };
    return {
      session: { run: work => this.#enter(seat, work) },
      connections: {
        status: () => this.#turn?.shared ? { state: 'ready', reason: null } : this.connections.status(this.provider),
        run: (_provider, submit) => this.#send(seat, submit),
        // Whether this photo was refused and may try again after the wait. Asked
        // once per refusal: a retry that the closed gate rejects is not one.
        retryAfterWait: () => { const { waits } = seat; seat.waits = false; return waits; },
      },
      // What this photo's own request said about the connection. Another
      // photo's rate limit must not decide how this photo is recorded.
      problem: () => seat.problem,
    };
  }

  // Nothing new is sent. Requests that are already open finish.
  close() {
    this.#closed = true;
    if (this.#timer !== null) { this.clearTimer(this.#timer); this.#timer = null; }
    for (const item of this.#queue.splice(0)) item.reject(new AiSchedulingCancelled());
  }

  #fail(error) { this.fault ??= error; this.close(); }

  // Refused photos go first, oldest first. The recovery request is then a
  // refused photo's own retry, as in a run with a limit of 1. A photo that is
  // always refused ends the run instead of costing one wait after another.
  #enter(seat, work) {
    if (this.#closed) return Promise.reject(new AiSchedulingCancelled());
    const item = { ...Promise.withResolvers(), seat, work };
    const at = seat.refused ? this.#queue.findIndex(({ seat: other }) => !other.refused || other.order > seat.order) : -1;
    this.#queue.splice(at < 0 ? this.#queue.length : at, 0, item);
    if (this.#turn?.accepting) this.#fill(this.#turn);
    else this.#begin();
    return item.promise;
  }

  #begin() {
    if (this.#closed || this.#turn || this.#timer !== null || !this.#queue.length) return;
    try {
      const { state, retryAt } = this.connections.status(this.provider);
      const wait = state === 'cooldown' ? retryAt - this.connections.limits.now() : 0;
      if (wait > 0 && wait <= this.waitCapMs) {
        this.#timer = this.setTimer(() => { this.#timer = null; this.#begin(); }, wait);
        if (this.#announced !== retryAt) { this.#announced = retryAt; this.onWait(wait); }
        return;
      }
    } catch (error) { this.#fail(error); return; }
    const turn = this.#turn = { accepting: false, shared: false, active: 0, sent: 0,
      ticket: null, problem: false, stops: false, done: Promise.withResolvers() };
    this.session.run(() => {
      turn.shared = this.limit > 1 && this.connections.status(this.provider).state === 'ready';
      turn.accepting = true;
      this.#fill(turn);
      return turn.done.promise;
    }).catch(error => {
      // The end of a turn that sent something is handled per photo.
      if (!turn.sent) { if (error?.cancelled) this.close(); else this.#fail(error); }
    }).then(() => { this.#turn = null; this.#begin(); });
  }

  #fill(turn) {
    while (!this.#closed && this.#queue.length && !turn.problem
      && (turn.sent === 0 || (turn.shared && turn.active < this.limit && this.session.extend()))) {
      this.#launch(turn, this.#queue.shift());
    }
    if (turn.active === 0) this.#end(turn);
  }

  #launch(turn, { work, resolve, reject }) {
    turn.sent++; turn.active++;
    this.peak = Math.max(this.peak, turn.active);
    Promise.resolve().then(work).then(resolve, reject).then(() => { turn.active--; this.#fill(turn); });
  }

  async #send(seat, submit) {
    const turn = this.#turn;
    Object.assign(seat, { problem: null, waits: false });
    if (!turn.shared) {
      const recovering = this.connections.status(this.provider).state === 'recovery-ready';
      let answer;
      try { answer = await this.connections.run(this.provider, submit); }
      catch (error) {
        const status = this.connections.status(this.provider);
        this.#note(turn, seat, error, { own: status, stored: status }, recovering);
        throw error;
      }
      this.#answered++;
      return answer;
    }
    const { limits } = this.connections;
    if (!turn.ticket) {
      let ticket;
      // Nothing was sent, so an error of our own is no photo's failure.
      try { ticket = limits.startProvider(aiBackendKey(this.provider)); }
      catch (error) { this.#fail(error); throw new AiSchedulingCancelled(); }
      if (ticket.state !== 'started') throw new AiConnectionPaused(this.connections.status(this.provider));
      turn.ticket = ticket;
    }
    let answer;
    try { answer = await submit(); }
    catch (error) {
      try { this.#note(turn, seat, error, limits.record(turn.ticket, error)); }
      catch (fault) { this.#fail(fault); }
      throw error;
    }
    this.#answered++;
    return answer;
  }

  #note(turn, seat, error, { own, stored }, recovering = false) {
    if (!['paused', 'cooldown'].includes(own.state)) { this.#answered++; return; }
    this.problem = seat.problem = stored ?? own;
    turn.problem = true;
    seat.waits = !recovering && this.isOverload(error) && this.problem.state === 'cooldown'
      && this.problem.retryAt - this.connections.limits.now() <= this.waitCapMs;
    if (seat.waits) { seat.refused = true; return; }
    turn.stops = true;
    this.cause ??= error;
  }

  #end(turn) {
    if (!turn.accepting) return;
    turn.accepting = false;
    try { if (turn.ticket) this.connections.limits.release(turn.ticket); }
    catch (error) { this.#fail(error); }
    if (turn.shared && turn.problem && !turn.stops && !this.#closed) this.#countRefusal();
    // A problem hands the scheduler turn over, as a failed request does today.
    if (turn.problem) turn.done.reject(new Error('The AI turn ended after a connection problem.'));
    else turn.done.resolve();
  }

  // The only place that turns "several at once" off for the rest of a run.
  #countRefusal() {
    this.#refusedBursts = this.#answered <= this.limit ? this.#refusedBursts + 1 : 0;
    this.#answered = 0;
    if (this.#refusedBursts < MAX_REFUSED_BURSTS) return;
    this.onStepDown(this.limit);
    this.limit = 1;
  }
}
