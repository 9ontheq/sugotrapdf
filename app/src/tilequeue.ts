// One queue for every tile request in the app. The core renders on a single
// thread, so sending everything at once would make a stale off-screen tile
// block the one the user is looking at. We keep a couple in flight and pick
// the most urgent next; callers re-prioritize by cancelling and resubmitting.

import { renderTile, TileReq } from "./core";

const MAX_IN_FLIGHT = 2;

interface Job {
  req: TileReq;
  prio: number; // lower = sooner
  ctl: AbortController;
  resolve: (b: ImageBitmap | null) => void;
}

const pending: Job[] = [];
let inFlight = 0;

export interface TileTicket {
  done: Promise<ImageBitmap | null>; // null when cancelled or failed
  cancel(): void;
}

export function requestTile(req: TileReq, prio: number): TileTicket {
  const ctl = new AbortController();
  let resolve!: (b: ImageBitmap | null) => void;
  const done = new Promise<ImageBitmap | null>((r) => (resolve = r));
  pending.push({ req, prio, ctl, resolve });
  pump();
  return {
    done,
    cancel() {
      ctl.abort();
      resolve(null);
    },
  };
}

function pump() {
  while (inFlight < MAX_IN_FLIGHT) {
    const job = takeNext();
    if (!job) {
      return;
    }
    inFlight++;
    renderTile(job.req, job.ctl.signal)
      .then(
        (b) => {
          if (job.ctl.signal.aborted) {
            b?.close();
            job.resolve(null);
          } else {
            job.resolve(b);
          }
        },
        () => job.resolve(null),
      )
      .finally(() => {
        inFlight--;
        pump();
      });
  }
}

function takeNext(): Job | undefined {
  // drop cancelled jobs, then take the lowest prio
  for (let i = pending.length - 1; i >= 0; i--) {
    if (pending[i].ctl.signal.aborted) {
      pending.splice(i, 1);
    }
  }
  let best = -1;
  for (let i = 0; i < pending.length; i++) {
    if (best < 0 || pending[i].prio < pending[best].prio) {
      best = i;
    }
  }
  return best < 0 ? undefined : pending.splice(best, 1)[0];
}
