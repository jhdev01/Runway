import * as fs from 'fs';
import { busy } from './diagLog';
import * as path from 'path';
import { app } from 'electron';
import { DEFAULT_CONFIG, type AppConfig } from '../shared/types';

export class ConfigStore {
  private filePath: string;

  constructor() {
    const userData = app.getPath('userData');
    this.filePath = path.join(userData, 'config.json');
  }

  read(): AppConfig {
    // A save still on its way to disk is the newest config.
    if (this.pending) return { ...DEFAULT_CONFIG, ...this.pending, version: 1 };
    try {
      if (!fs.existsSync(this.filePath)) {
        this.write(DEFAULT_CONFIG);
        return DEFAULT_CONFIG;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<AppConfig>;
      // Merge with defaults so newly added fields work for existing installs
      return { ...DEFAULT_CONFIG, ...parsed, version: 1 };
    } catch (err) {
      console.error('[config] read failed, returning defaults', err);
      return DEFAULT_CONFIG;
    }
  }

  /**
   * Saves in the background (the main process doesn't wait on the disk),
   * compact, and safely: written to a temp file, then swapped in, so a crash
   * mid-save never leaves a half-written settings file. Saves queue up in
   * order; if several are waiting, only the newest is written.
   */
  private pending: AppConfig | null = null;
  private writing = false;
  write(config: AppConfig): void {
    this.pending = config;
    if (!this.writing) void this.drain();
  }
  private async drain(): Promise<void> {
    this.writing = true;
    try {
      while (this.pending) {
        const cfg = this.pending;
        this.pending = null;
        try {
          const dir = path.dirname(this.filePath);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          const body = busy('saving settings', () => JSON.stringify(cfg));
          const tmp = this.filePath + '.tmp';
          await fs.promises.writeFile(tmp, body, 'utf8');
          await fs.promises.rename(tmp, this.filePath);
        } catch (err) {
          console.error('[config] write failed', err);
        }
      }
    } finally {
      this.writing = false;
    }
  }
  /** Quitting: finish any save still waiting, synchronously. */
  flushSync(): void { if (this.pending) this.writeNowSync(this.pending); }
  /** Write now, waiting for it (quitting). */
  writeNowSync(config: AppConfig): void {
    try {
      this.pending = null;
      fs.writeFileSync(this.filePath, JSON.stringify(config), 'utf8');
    } catch (err) { console.error('[config] write failed', err); }
  }

  getPath(): string {
    return this.filePath;
  }
}
