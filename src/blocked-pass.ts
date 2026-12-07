/**
 * 止める一覧に当たった要求を通す証(security-connection 8節・9節)。
 *
 * 接続の止めは回線(IP)で照らす。ところが回線は共有される —— 携帯の回線・CGNAT は多くの人が同じ IP を使い、
 * Cloudflare の Worker の出口は世界中の Worker で同じ。同じ回線の誰かが探って止まると、正規のアプリや導入まで止まる。
 * そこで「回線ではなく、端末か導入で通す」証を、当たった時だけ確かめる(ふだんの要求には掛からない)。
 *
 *   - 端末証明の通ったアプリ(8節): ID が署名したアクセストークンの印 att(managed.ts の attestedAppRequest)。
 *   - 導入ごとの鍵(9節): 製品の導入(KuroCMS の app と番人など)が Entamy の口へ添える X-Entamy-Install-Key。
 *
 * 2026-12-07・利用者「スマホの端末証明、cms の他にも出てきそうです。共通のライブラリー又はコードで準備して使うように」。
 * 証を確かめる側(passAny・installKeyPass)と、証を添える側(withInstallKey・useInstallKeyForEntamy)をここに 1 つだけ置く。
 * 製品・サービスに写さない。証を足すときは、ここに足す。
 */

/** 止める一覧に当たった要求を通すかどうか。投げたら通さない。 */
export type BlockedPass<E = unknown> = (request: Request, env: E) => Promise<boolean>;

/** 証を順に確かめ、どれか 1 つが合えば通す。どれかが投げても、残りは確かめる。 */
export function passAny<E>(...passes: (BlockedPass<E> | undefined)[]): BlockedPass<E> {
  const list = passes.filter((p): p is BlockedPass<E> => typeof p === 'function');
  return async (request, env) => {
    for (const p of list) {
      if (await p(request, env).catch(() => false)) return true;
    }
    return false;
  };
}

/** 導入の鍵を添える見出し。 */
export const INSTALL_KEY_HEADER = 'x-entamy-install-key';
/** 導入の鍵の形(Security の導入の鍵・security-signals 2.1節)。 */
const INSTALL_KEY_RE = /^sek_[A-Za-z0-9_-]{16,256}$/;
const SECURITY_ORIGIN = 'https://security.entamy.com';

/** 控えの長さ。合う答えは 5 分(取り消しが効くまで最大 5 分)・合わない答えは 1 分。件数の上限: 1 つの Worker で 1,000 本。 */
const OK_MS = 5 * 60_000;
const NG_MS = 60_000;
const CACHE_MAX = 1000;

interface InstallKeyPassOptions {
  /** 試験用。既定は env.SECURITY(束ね)か https。 */
  fetcher?: { fetch(input: Request | string, init?: RequestInit): Promise<Response> };
  now?: () => number;
}

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 導入ごとの鍵の証(9節)。見出しの鍵を Security に確かめ(鍵そのもので名乗る)、生きている導入の鍵なら通す。
 * 答えは鍵のハッシュごとに控える(要求ごとには訊かない)。Security に届かなければ通さない(止める側に倒す)。
 */
export function installKeyPass(opts: InstallKeyPassOptions = {}): BlockedPass<{ SECURITY?: InstallKeyPassOptions['fetcher'] }> {
  const cache = new Map<string, { ok: boolean; until: number }>();
  const now = opts.now ?? (() => Date.now());
  return async (request, env) => {
    const key = (request.headers.get(INSTALL_KEY_HEADER) ?? '').trim();
    if (!INSTALL_KEY_RE.test(key)) return false;
    const id = await sha256(key);
    const t = now();
    const hit = cache.get(id);
    if (hit && hit.until > t) return hit.ok;
    const f = opts.fetcher ?? env?.SECURITY ?? { fetch: (i: Request | string, n?: RequestInit) => fetch(i, n) };
    let ok = false;
    try {
      const res = await f.fetch(`${SECURITY_ORIGIN}/internal/v1/install-keys/check`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (res.status !== 200 && res.status !== 401) return false; // 届かない・落ちている時は控えない(次の要求で訊き直す)
      ok = res.status === 200 && typeof ((await res.json().catch(() => null)) as { caller?: unknown } | null)?.caller === 'string';
    } catch {
      return false;
    }
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(id, { ok, until: t + (ok ? OK_MS : NG_MS) });
    return ok;
  };
}

/** Entamy の口か(鍵を添えてよい宛先)。https の entamy.com とその下だけ。 */
export function isEntamyUrl(url: string | URL): boolean {
  try {
    const u = typeof url === 'string' ? new URL(url) : url;
    return u.protocol === 'https:' && (u.hostname === 'entamy.com' || u.hostname.endsWith('.entamy.com'));
  } catch {
    return false;
  }
}

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * 導入の鍵を添える fetch を作る(9節「添える側」)。Entamy の口への要求にだけ見出しを付け、ほかの宛先には付けない。
 * 鍵が無ければ、元の fetch をそのまま返す。
 */
export function withInstallKey(key: string | undefined | null, base: FetchFn): FetchFn {
  const k = (key ?? '').trim();
  if (!INSTALL_KEY_RE.test(k)) return base;
  return (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!isEntamyUrl(url)) return base(input, init);
    const req = new Request(input as RequestInfo, init);
    if (!req.headers.has(INSTALL_KEY_HEADER)) req.headers.set(INSTALL_KEY_HEADER, k);
    return base(req);
  };
}

const ORIGINAL_FETCH = Symbol.for('entamy.installKey.originalFetch');

/**
 * Worker の全体の fetch に導入の鍵を添える(9節「添えるのは部品が行い、呼ぶ所ごとに書かない」)。
 * 呼ぶ所(版の取り寄せ・導入口・ID・Notice・Defects・共通の部品の中)を 1 つずつ直すと、直し忘れた口だけ止まる。
 * 鍵は導入ごとに 1 本で、Worker の中で変わらない(Secret)ので、入口で毎回呼んでよい(同じ鍵なら何もしない)。
 */
export function useInstallKeyForEntamy(key: string | undefined | null): void {
  const g = globalThis as unknown as { fetch: FetchFn; [ORIGINAL_FETCH]?: { base: FetchFn; key: string } };
  const k = (key ?? '').trim();
  const state = g[ORIGINAL_FETCH];
  if (state?.key === k) return;
  const base = state?.base ?? g.fetch.bind(globalThis);
  g.fetch = withInstallKey(k, base);
  g[ORIGINAL_FETCH] = { base, key: k };
}
