import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { HOSPITAL_TIMEZONE, getTimeZoneAbbrev } from '@theatre-broker/shared';
import { BrokerStateService } from './services/broker-state.service';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [RouterOutlet, RouterLink, RouterLinkActive],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="shell">
      <header class="topbar">
        <div class="topbar-left">
          <a routerLink="/timeline" class="brand">
            <span class="brand-badge">+</span>
            <span class="brand-name">Theatre Broker</span>
          </a>

          <nav class="nav-links" aria-label="Primary navigation">
            <a routerLink="/timeline" routerLinkActive="active" class="nav-link">Timeline</a>
            <a routerLink="/bookings" routerLinkActive="active" class="nav-link">Bookings</a>
            <a routerLink="/resources" routerLinkActive="active" class="nav-link">Resources</a>
            <a routerLink="/audit" routerLinkActive="active" class="nav-link">Audit ledger</a>
          </nav>
        </div>

        <div class="topbar-right">
          <span class="pill">
            {{ tzLabel() }}
          </span>
          <span class="pill tabular">
            <span class="status-dot" [class.offline]="!state.wsConnected()"></span>
            {{ state.wsConnected() ? 'Live' : 'Reconnecting' }} · seq {{ state.ledgerSeq().toLocaleString() }}
          </span>
        </div>
      </header>

      <main class="main-wrap">
        <router-outlet />
      </main>
    </div>
  `,
  styles: [
    `
      .shell {
        min-height: 100vh;
        display: flex;
        flex-direction: column;
        background: var(--bg);
      }

      .topbar {
        height: 54px;
        background: var(--nav-bg);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0 24px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        position: sticky;
        top: 0;
        z-index: 40;
      }

      .topbar-left {
        display: flex;
        align-items: center;
        gap: 32px;
        height: 100%;
      }

      .brand {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        text-decoration: none;
        color: #ffffff;
        font-weight: 700;
        font-size: 16px;
        letter-spacing: -0.01em;
      }

      .brand-badge {
        width: 24px;
        height: 24px;
        border-radius: 6px;
        background: #14b8a6;
        color: #062121;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 18px;
        font-weight: 800;
        line-height: 1;
      }

      .nav-links {
        display: flex;
        align-items: stretch;
        gap: 24px;
        height: 100%;
      }

      .nav-link {
        display: inline-flex;
        align-items: center;
        color: rgba(255, 255, 255, 0.72);
        text-decoration: none;
        font-size: 13px;
        font-weight: 500;
        border-bottom: 2px solid transparent;
        padding: 0 2px;
        transition: color 0.15s ease, border-color 0.15s ease;
      }

      .nav-link:hover {
        color: #ffffff;
      }

      .nav-link.active {
        color: #ffffff;
        font-weight: 600;
        border-bottom-color: #2dd4bf;
      }

      .topbar-right {
        display: flex;
        align-items: center;
        gap: 10px;
      }

      .pill {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        background: var(--nav-pill);
        color: #d7eceb;
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 999px;
        padding: 5px 12px;
        font-size: 12px;
        font-weight: 500;
      }

      .status-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #34d399;
        box-shadow: 0 0 0 2px rgba(52, 211, 153, 0.25);
      }

      .status-dot.offline {
        background: #f59e0b;
        box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.25);
      }

      .main-wrap {
        flex: 1;
        padding: 18px 24px 28px;
        max-width: 1600px;
        width: 100%;
        margin: 0 auto;
      }
    `,
  ],
})
export class AppComponent {
  readonly state = inject(BrokerStateService);
  readonly tzLabel = computed(
    () => `${HOSPITAL_TIMEZONE} · ${getTimeZoneAbbrev(this.state.nowMs(), HOSPITAL_TIMEZONE)}`
  );
}
