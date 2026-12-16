import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { prerenderToNodeStream } from 'react-dom/static';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import { AppProvider } from './context';
import { ViewerProvider } from './contexts/ViewerContext';
import { LanGate, type AuthStatus } from './components/LanGate';
import { apiKey } from './queryClient';
import { Empty, ErrorNotice, GallerySkeleton, PageHeader, Pagination, Thumbnail } from './components/ui';

const render = (node: React.ReactNode) => renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);

describe('shared UI semantics', () => {
  it('keeps page hierarchy, descriptions and actions accessible', () => {
    const html = render(<PageHeader eyebrow="Library" title="Your photographs" description="Your local collection" actions={<button>Import</button>} />);
    expect(html).toContain('<h1>Your photographs</h1>');
    expect(html).toContain('Your local collection');
    expect(html).toContain('<button>Import</button>');
  });
  it('provides one announced loading state with decorative skeletons', () => {
    const html = render(<GallerySkeleton label="Loading photographs" />);
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-label="Loading photographs"');
    expect(html.match(/class="skeleton-tile"/g)).toHaveLength(12);
    expect(html.match(/aria-hidden="true"/g)).toHaveLength(12);
  });
  it('preserves empty-state recovery and labelled image fallbacks', () => {
    expect(render(<Empty title="No photographs" description="Connect a library"><button>Add library</button></Empty>)).toContain('<button>Add library</button>');
    expect(render(<Thumbnail src={null} alt="Holiday" />)).toContain('aria-label="Holiday: preview unavailable"');
    expect(render(<Thumbnail src={null} alt="" />)).not.toContain('role="img"');
  });
  it('announces errors and offers a retry control', () => {
    const html = render(<ErrorNotice error="Library disconnected" retry={() => {}} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Try again');
  });
  it('disables unavailable pagination actions', () => {
    const html = render(<Pagination page={1} total={10} limit={60} onPage={() => {}} />);
    expect(html.match(/disabled=""/g)).toHaveLength(2);
    expect(html).toContain('aria-label="Pagination"');
  });
});

describe('application route rendering', () => {
  it.each(['/', '/photos', '/photos?view=videos', '/photos?view=recently-added', '/videos', '/recently-added', '/people', '/clusters', '/review', '/duplicates', '/cleanup', '/search', '/settings', '/health', '/timeline', '/events', '/map', '/albums', '/favorites', '/storage', '/libraries', '/deleted', '/no-faces'])('renders %s without React errors', async path => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // prerender waits for code-split (lazy) screens instead of emitting their skeleton.
      const { prelude } = await prerenderToNodeStream(
        <QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={[path]}>
          <AppProvider><ViewerProvider><App /></ViewerProvider></AppProvider>
        </MemoryRouter></QueryClientProvider>,
      );
      let html = '';
      for await (const chunk of prelude) html += chunk.toString();
      expect(html).toContain('id="main-content"');
      expect(html).toContain('aria-label="Main navigation"');
      expect(html).toContain('aria-label="Settings"');
      expect(html).toContain('aria-label="Open navigation"');
      expect(html).toMatch(/<h1>/);
      expect(errors).not.toHaveBeenCalled();
    } finally { errors.mockRestore(); }
  });
});

describe('network access gate', () => {
  it('waits for the session check before rendering protected pages', () => {
    const html = renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>
      <LanGate>{() => <main>Private library</main>}</LanGate>
    </QueryClientProvider>);
    expect(html).toContain('Checking network access');
    expect(html).not.toContain('Private library');
  });

  it('prompts for the configured passphrase on a locked network device', () => {
    const client = new QueryClient();
    client.setQueryData<AuthStatus>(apiKey('/auth/status'), {
      pin_enabled: true, guest_enabled: false, is_local_host: false, authenticated: false, role: null,
    });
    const html = renderToStaticMarkup(<QueryClientProvider client={client}>
      <LanGate>{() => <main>Private library</main>}</LanGate>
    </QueryClientProvider>);
    expect(html).toContain('aria-label="Network passphrase"');
    expect(html).not.toContain('Private library');
  });
});
