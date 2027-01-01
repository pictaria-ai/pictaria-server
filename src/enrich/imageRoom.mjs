// Memory for the images of a run that has several requests open. Images load
// one at a time, and the next one loads only when even the largest file the
// download allows would still fit. So very large images mean fewer requests.
export const HELD_IMAGE_BYTES = 96 * 1024 * 1024;

export class ImageRoom {
  #held = 0;
  #loading = false;
  #waiting = [];

  constructor(largestDownload, budget = HELD_IMAGE_BYTES) {
    this.largestDownload = largestDownload;
    this.budget = budget;
  }

  get held() { return this.#held; }

  // Resolves when this photo may load its image.
  async enter() {
    while (this.#loading || (this.#held > 0 && this.#held + this.largestDownload > this.budget)) {
      await new Promise(resolve => this.#waiting.push(resolve));
    }
    this.#loading = true;
    let bytes = null;
    // The download ended, with an image of this size or without one.
    const loaded = (size = 0) => {
      if (bytes !== null) return;
      bytes = size;
      this.#held += size;
      this.#loading = false;
      this.#waiting.shift()?.();
    };
    // The photo is done and its image is no longer needed.
    const leave = () => {
      loaded();
      this.#held -= bytes;
      this.#waiting.shift()?.();
    };
    return { loaded, leave };
  }
}
