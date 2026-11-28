// Splits a multipart/x-mixed-replace MJPEG byte stream into JPEG frames.
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
const MAX = 6 * 1024 * 1024;

export class MjpegParser {
  constructor(onFrame) { this.onFrame = onFrame; this.buf = Buffer.alloc(0); }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const s = this.buf.indexOf(SOI);
      if (s < 0) { this.buf = this.buf.subarray(Math.max(0, this.buf.length - 512)); return; }
      // Prefer the part's Content-Length when the camera sends one.
      const head = this.buf.subarray(Math.max(0, s - 512), s).toString('latin1');
      const lens = [...head.matchAll(/content-length:\s*(\d+)/gi)];
      const len = lens.length ? Number(lens[lens.length - 1][1]) : 0;
      let end = -1;
      if (len > 4 && len < MAX) {
        if (this.buf.length < s + len) return this.keep(s);
        end = s + len;
      } else {
        const e = this.buf.indexOf(EOI, s + 2);
        if (e < 0) return this.keep(s);
        end = e + 2;
      }
      const frame = Buffer.from(this.buf.subarray(s, end));
      this.buf = this.buf.subarray(end);
      if (frame.length > 100) this.onFrame(frame);
    }
  }

  keep(s) {
    // Keep up to 512 bytes before the frame so its part headers stay readable.
    this.buf = this.buf.subarray(Math.max(0, s - 512));
    if (this.buf.length > MAX) this.buf = Buffer.alloc(0);
  }
}
