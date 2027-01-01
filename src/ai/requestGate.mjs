import { AiConnectionPaused } from './connections.mjs';
import { aiBackendKey } from './providerLimits.mjs';
import { AiSchedulingCancelled } from './scheduler.mjs';

// Every request of an Enrich run that may have several open at once goes
// through here. Such a run holds one scheduler turn and one connection ticket
// for all its open requests. A run with a limit of 1 does not use this.
//
// The first connection problem is stored at once and ends the run: nothing new
// is sent, the open requests finish and the ticket goes back. If the connection
// has to recover when a run starts, the first request goes alone. It is then an
// ordinary single request through AiConnections.run().
export class RequestGate {
  #queue = []; // photos that wait to send
  #turn = null; // the scheduler turn in use
  #closed = false;

  constructor({ session, connections, provider, limit }) {
    Object.assign(this, { session, connections, provider, limit });
    this.problem = null; // the connection problem as last stored
    this.cause = null; // the answer that ended the run
    this.fault = null; // an error of our own, such as a failed database write
    this.peak = 0;
  }

  get open() { return this.#turn?.active ?? 0; }
  get closed() { return this.#closed; }

  // One seat per photo. It stands in for the scheduler session and the
  // connection guard that a single request uses.
  seat() {
    const seat = { problem: null, failing: false };
    return {
      session: { run: work => this.#enter(work) },
      connections: {
        status: () => this.#turn?.shared ? { state: 'ready', reason: null } : this.connections.status(this.provider),
        run: (_provider, submit) => this.#send(seat, submit),
        // The status of an answer arrives before its text. From an error status
        // on, nothing new is sent until it is clear what the error means.
        onStatus: status => {
          if (!this.#turn?.shared || seat.failing || (status >= 200 && status < 300)) return;
          seat.failing = true; this.#turn.failing++;
        },
      },
      // What this photo's own request said about the connection. Another
      // photo's rate limit must not decide how this photo is recorded.
      problem: () => seat.problem,
    };
  }

  // Nothing new is sent. Requests that are already open finish.
  close() {
    this.#closed = true;
    for (const { reject } of this.#queue.splice(0)) reject(new AiSchedulingCancelled());
  }

  #fail(error) { this.fault ??= error; this.close(); }

  #enter(work) {
    if (this.#closed) return Promise.reject(new AiSchedulingCancelled());
    const item = { ...Promise.withResolvers(), work };
    this.#queue.push(item);
    if (this.#turn?.accepting) this.#fill(this.#turn);
    else this.#begin();
    return item.promise;
  }

  #begin() {
    if (this.#closed || this.#turn || !this.#queue.length) return;
    const turn = this.#turn = { accepting: false, shared: false, active: 0, sent: 0, failing: 0,
      ticket: null, unsaved: false, done: Promise.withResolvers() };
    this.session.run(() => {
      turn.shared = this.connections.status(this.provider).state === 'ready';
      turn.accepting = true;
      this.#fill(turn);
      return turn.done.promise;
    }).catch(error => {
      // The end of a turn that sent something is handled per photo.
      if (!turn.sent) { if (error?.cancelled) this.close(); else this.#fail(error); }
    }).then(() => { this.#turn = null; this.#begin(); });
  }

  #fill(turn) {
    while (!this.#closed && this.#queue.length && !turn.failing
      && (turn.sent === 0 || (turn.shared && turn.active < this.limit && this.session.extend()))) this.#launch(turn, this.#queue.shift());
    if (turn.active === 0) this.#end(turn);
  }

  // The request goes out before this returns. What stops the gate, such as a
  // ticket that cannot be claimed, is then known before the next photo's turn.
  // A request leaves the count before its photo hears the answer, because the
  // photo may send again at once, with the stricter prompt.
  #launch(turn, { work, resolve, reject }) {
    turn.sent++; turn.active++;
    this.peak = Math.max(this.peak, turn.active);
    new Promise(started => started(work())).finally(() => { turn.active--; this.#fill(turn); }).then(resolve, reject);
  }

  async #send(seat, submit) {
    const turn = this.#turn;
    seat.problem = null;
    if (!turn.shared) {
      try { return await this.connections.run(this.provider, submit); }
      catch (error) {
        const status = this.connections.status(this.provider);
        // Still taken after the answer: our own database did not store it.
        if (status.state === 'busy' && !(error instanceof AiConnectionPaused)) { this.#fail(error); throw new AiSchedulingCancelled(); }
        this.#note(seat, error, { own: status, stored: status });
        throw error;
      }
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
    try { return await submit(); }
    catch (error) {
      try { this.#note(seat, error, limits.record(turn.ticket, error)); }
      catch (fault) {
        // The problem is not stored, so the ticket stays out and protects the
        // connection until the next start, as after a single request.
        turn.unsaved = true;
        this.#fail(fault);
        throw new AiSchedulingCancelled();
      }
      throw error;
    } finally { if (seat.failing) { seat.failing = false; turn.failing--; } }
  }

  // The first problem with the connection ends the run.
  #note(seat, error, { own, stored }) {
    if (!['paused', 'cooldown'].includes(own.state)) return;
    this.problem = seat.problem = stored ?? own;
    this.cause ??= error;
    this.close();
  }

  #end(turn) {
    if (!turn.accepting) return;
    turn.accepting = false;
    try { if (turn.ticket && !turn.unsaved) this.connections.limits.release(turn.ticket); }
    catch (error) { this.#fail(error); }
    // A problem hands the scheduler turn over, as a failed request does today.
    if (this.problem) turn.done.reject(new Error('The AI turn ended after a connection problem.'));
    else turn.done.resolve();
  }
}
