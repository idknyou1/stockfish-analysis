import { Chess } from '../lib/chess.js';
import { createMockUci } from './mock-uci.js';
export class MockWorker {
  constructor() {
    this.onmessage = null;
    this.core = createMockUci((line) => setTimeout(() => this.onmessage && this.onmessage({ data: line }), 0), Chess);
  }
  postMessage(cmd) { this.core.handle(cmd); }
  terminate() { this.core.dispose(); }
}
export const mockFactory = () => new MockWorker();
