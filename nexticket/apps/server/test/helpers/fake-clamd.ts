import { createServer, type Server, type Socket } from 'node:net';

/**
 * A tiny clamd stand-in speaking the real INSTREAM and PING protocol. It "detects" a harmless
 * marker string instead of the EICAR test file, so no antivirus on the developer's machine
 * quarantines the test sources.
 */
export const TEST_MALWARE_MARKER = 'NEXTICKET-TEST-MALWARE-MARKER';

export class FakeClamd {
  private server: Server | null = null;
  port = 0;
  scans = 0;
  /** When set, answers every scan with this ERROR line instead. */
  failWith: string | null = null;

  async start(): Promise<void> {
    this.server = createServer((socket) => this.handle(socket));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server!.address() as { port: number }).port;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = null;
  }

  private handle(socket: Socket): void {
    let buf = Buffer.alloc(0);
    let mode: 'command' | 'stream' = 'command';
    const data: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (mode === 'command') {
        const end = buf.indexOf(0);
        if (end < 0) return;
        const cmd = buf.subarray(0, end).toString();
        buf = buf.subarray(end + 1);
        if (cmd === 'zPING') {
          socket.end('PONG\0');
          return;
        }
        if (cmd !== 'zINSTREAM') {
          socket.end('UNKNOWN COMMAND\0');
          return;
        }
        mode = 'stream';
      }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len === 0) {
          this.scans++;
          const content = Buffer.concat(data).toString('latin1');
          if (this.failWith) socket.end(`${this.failWith} ERROR\0`);
          else socket.end(content.includes(TEST_MALWARE_MARKER) ? 'stream: NexTicket.Test.Marker FOUND\0' : 'stream: OK\0');
          buf = Buffer.alloc(0);
          return;
        }
        if (buf.length < 4 + len) return;
        data.push(buf.subarray(4, 4 + len));
        buf = buf.subarray(4 + len);
      }
    });
    socket.on('error', () => {});
  }
}
