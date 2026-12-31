// my-config.service.ts
import { Inject, Injectable } from '@angular/core';
import { MY_CONFIG } from './tokens';
import { DocModelType } from './shared/model';

import type { CloverApi } from './clover-api';

export interface MyConfig {
  apiUrl?: string;
  timeout?: number;
  doc?: DocModelType;
  fileName?: string;
  serverUrl?: string;
  /** Render only the content-first agent panel, without the desktop workbench shell. */
  agentOnly?: boolean;
  /** Whether the agent-only panel shows its built-in session list (default true). */
  sessionlistView?: boolean;
  /** Called once the embedded panel is ready, with a controller the host can use. */
  onReady?: (api: CloverApi) => void;
}

@Injectable({
  providedIn: 'root'
})
export class MyConfigService {
  constructor(@Inject(MY_CONFIG) private config: MyConfig) {}

  getApiUrl(): string | undefined {
    return this.config.apiUrl;
  }

  getTimeout(): number | undefined {
    return this.config.timeout;
  }

  getDoc(): DocModelType | undefined {
    return this.config.doc;
  }

  getFileName(): string | undefined {
    return this.config.fileName;
  }

  getServerUrl(): string | undefined {
    return this.config.serverUrl;
  }

  getAgentOnly(): boolean {
    return this.config.agentOnly === true;
  }

  getSessionlistView(): boolean {
    return this.config.sessionlistView !== false;
  }

  getOnReady(): ((api: CloverApi) => void) | undefined {
    return this.config.onReady;
  }

}