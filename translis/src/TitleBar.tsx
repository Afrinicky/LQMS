import { useEffect, useState } from 'react';

/**
 * The window's own frame, drawn by the application.
 *
 * Electron's default frame brings a menu bar with File, Edit, View, Window
 * and Help on it, and TransLis has no file to open and no document to edit.
 * The window is frameless and this is what replaces the chrome: the title,
 * somewhere to drag, and the three controls.
 *
 * On macOS the system's own controls are kept — removing them is not done
 * there — so only the drag region and the title are drawn.
 */
type Controls = {
  minimise: () => Promise<unknown>;
  maximise: () => Promise<unknown>;
  close: () => Promise<unknown>;
  menu: (at: { x: number; y: number }) => Promise<unknown>;
  onStateChange: (handler: (state: { maximized: boolean }) => void) => () => void;
};

function controls(): Controls | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { transLis?: { window?: Controls } }).transLis;
  return bridge?.window ?? null;
}

/** True in the desktop application, false when the pages are served to a browser. */
export function hasWindowFrame(): boolean {
  return controls() !== null;
}

const MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || '');

/**
 * `name` is what the bar calls the window. The print window passes its own and
 * leaves out the menu, which acts on the main window.
 */
export default function TitleBar({ name = 'TransLis', menu = true }: { name?: string; menu?: boolean } = {}) {
  const api = controls();
  const [maximised, setMaximised] = useState(false);

  useEffect(() => api?.onStateChange(state => setMaximised(Boolean(state?.maximized))), [api]);

  // Served in a browser rather than the desktop application: there is no
  // window to control and nothing to draw.
  if (!api) return null;

  return (
    <div className="titlebar">
      {menu && (
        <button type="button" className="tb-menu" aria-label="Menu" title="Menu"
          onClick={event => {
            const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
            void api.menu({ x: box.left, y: box.bottom });
          }}>
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path d="M2.5 4h9M2.5 7h9M2.5 10h9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
        </button>
      )}
      <div className={`titlebar-drag${menu ? '' : ' no-menu'}`}>
        <span className="titlebar-name">{name}</span>
      </div>
      {!MAC && (
        <div className="titlebar-controls">
          <button type="button" className="tb-btn" aria-label="Minimise" title="Minimise"
            onClick={() => void api.minimise()}>
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path d="M1 5h8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
            </svg>
          </button>
          <button type="button" className="tb-btn" aria-label={maximised ? 'Restore' : 'Maximise'}
            title={maximised ? 'Restore' : 'Maximise'} onClick={() => void api.maximise()}>
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              {maximised ? (
                <>
                  <rect x="1.1" y="2.6" width="6.3" height="6.3" rx="1.3" stroke="currentColor" strokeWidth="1.1" />
                  <path d="M3.4 2.3V1.9A1 1 0 0 1 4.4 1h3.5A1.1 1.1 0 0 1 9 2.1v3.5a1 1 0 0 1-.9 1h-.4"
                    stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
                </>
              ) : (
                <rect x="1.1" y="1.1" width="7.8" height="7.8" rx="1.6" stroke="currentColor" strokeWidth="1.1" />
              )}
            </svg>
          </button>
          <button type="button" className="tb-btn tb-close" aria-label="Close" title="Close"
            onClick={() => void api.close()}>
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path d="M1.6 1.6l6.8 6.8M8.4 1.6l-6.8 6.8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      )}
    </div>
  );
}
