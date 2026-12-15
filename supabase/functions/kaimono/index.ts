// みんなの買い物リスト (kaimono): the shared shopping list page's only backend. No sign-in: a
// list's id is a long random secret carried in the page's link, and whoever has it can read and
// change that list. Verify JWT must be off. Tables: see the kaimono migration.
// Secret needed: ANTHROPIC_API_KEY (Edge Functions → Secrets).
//
// POST {action, list?, ...}
//   create                         → {list}            (new empty list; 20 per IP per day)
//   get      {list, rev?}          → {rev, items, members} | {rev, same: true}
//   put_item {list, id, data}      → {ok}
//   del_item {list, id}            → {ok}
//   put_member {list, id, name, at} → {ok}
//   del_member {list, id}          → {ok}
//   recipe   {list, dish, n}       → {items: [{name, sv, qty, cat, pantry}]}
//   translate {list, names}        → {sv: {日本語名: svenska}}
// The AI actions are capped per list, per IP and in total each day (kaimono_quota).
import { createClient } from 'npm:@supabase/supabase-js@2';
import Anthropic from 'npm:@anthropic-ai/sdk@1.21.0';
import { zodOutputFormat } from 'npm:@anthropic-ai/sdk@1.21.0/helpers/zod';
import { z } from 'npm:zod@4';

const ALLOWED_ORIGINS = new Set([
  'https://morks015130.github.io',
  'http://localhost:8787', // trying the page on this Mac
]);
const MODEL = 'claude-opus-5-5';
const CATS = ['野菜・果物', '肉・魚', '乳製品・卵', 'パン・米・麺', '調味料・飲料', '日用品', 'その他'] as const;
const LIMITS = {
  createPerIp: 20,
  writesPerIp: 5000,
  aiPerList: 60,
  aiPerIp: 100,
  aiTotal: 400,
  itemsPerList: 400,
  membersPerList: 40,
};

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const anthropic = new Anthropic({ apiKey: Deno.env.get('ANTHROPIC_API_KEY') });

function corsFor(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') ?? '';
  return ALLOWED_ORIGINS.has(origin)
    ? {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'content-type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      Vary: 'Origin',
    }
    : {};
}

const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const LIST_RE = /^[A-Za-z0-9]{24}$/;
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function newListId(): string {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => abc[b % 62]).join('');
}

// Keeps only the fields the page uses, each a bounded string, number or boolean
function cleanItem(d: Record<string, unknown>) {
  const name = str(d.name, 60);
  if (!name) return null;
  return {
    name,
    sv: str(d.sv, 60),
    qty: str(d.qty, 60),
    cat: (CATS as readonly string[]).includes(d.cat as string) ? d.cat : 'その他',
    dish: str(d.dish, 80),
    by: str(d.by, 20),
    at: typeof d.at === 'number' && Number.isFinite(d.at) ? d.at : Date.now(),
    done: d.done === true,
    doneBy: str(d.doneBy, 20),
    home: d.home === true,
    bring: str(d.bring, 60),
  };
}

async function quota(key: string, limit: number): Promise<boolean> {
  const { data, error } = await supabase.rpc('kaimono_quota', { p_key: key, p_limit: limit });
  if (error) {
    console.error('quota failed', error);
    return false;
  }
  return data === true;
}

const RecipeSchema = z.object({
  items: z.array(z.object({
    name: z.string(),
    sv: z.string(),
    qty: z.string(),
    cat: z.enum(CATS),
    pantry: z.boolean(),
  })),
});
const TranslateSchema = z.object({ items: z.array(z.object({ ja: z.string(), sv: z.string() })) });

const SV_RULES = `- スウェーデン語は、スウェーデンのスーパーで通じる一般的な名前にする。名詞は不定形単数、固有名詞以外は小文字(例:牛乳→"mjölk"、玉ねぎ→"gul lök"、醤油→"sojasås")。
- スウェーデンにない日本の食材は、通じる言い方か、ローマ字に短い説明を付ける(例:みりん→"mirin (söt risvin)")。`;

async function askRecipe(dish: string, n: number) {
  const res = await anthropic.messages.parse({
    model: MODEL,
    max_tokens: 4000,
    output_config: { effort: 'low', format: zodOutputFormat(RecipeSchema) },
    messages: [{
      role: 'user',
      content: `料理「${dish}」を${n}人前作るための、一般的な家庭向けレシピの材料を挙げてください。
- qtyは買い物で使いやすい分量(例:"300g","2個","1/2本","大さじ2")。${n}人前に合わせる。
- catは材料の売り場に近いもの。
- pantryは、塩・砂糖・醤油・油など多くの家庭に常備されている調味料ならtrue、それ以外はfalse。
- svは材料のスウェーデン語名。
${SV_RULES}
- 水は含めない。料理名として成り立たない入力なら items を空にする。`,
    }],
  });
  if (res.stop_reason === 'refusal' || !res.parsed_output) return [];
  return res.parsed_output.items.slice(0, 40);
}

async function askTranslate(names: string[]) {
  const res = await anthropic.messages.parse({
    model: MODEL,
    max_tokens: 4000,
    output_config: { effort: 'low', format: zodOutputFormat(TranslateSchema) },
    messages: [{
      role: 'user',
      content: `次の食材・日用品の日本語名を、それぞれスウェーデン語に訳してください。jaには渡した名前をそのまま入れる。
${SV_RULES}
訳す名前:${JSON.stringify(names)}`,
    }],
  });
  const out: Record<string, string> = {};
  if (res.stop_reason === 'refusal' || !res.parsed_output) return out;
  for (const { ja, sv } of res.parsed_output.items) if (names.includes(ja) && sv.trim()) out[ja] = sv.trim().slice(0, 60);
  return out;
}

Deno.serve(async (req) => {
  const cors = corsFor(req);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: 'invalid JSON' }, 400);
  }
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'unknown';
  const action = body.action;

  if (action === 'create') {
    if (!(await quota(`create:${ip}`, LIMITS.createPerIp))) return json({ error: '今日はこれ以上リストを作れません' }, 429);
    const id = newListId();
    const { error } = await supabase.from('kaimono_lists').insert({ id });
    if (error) {
      console.error('create failed', error);
      return json({ error: 'create failed' }, 500);
    }
    return json({ list: id });
  }

  const list = typeof body.list === 'string' && LIST_RE.test(body.list) ? body.list : '';
  if (!list) return json({ error: 'リンクが正しくありません' }, 404);
  const { data: row } = await supabase.from('kaimono_lists').select('rev').eq('id', list).maybeSingle();
  if (!row) return json({ error: 'リストが見つかりません' }, 404);

  if (action === 'get') {
    if (typeof body.rev === 'number' && body.rev === row.rev) return json({ rev: row.rev, same: true });
    const [items, members] = await Promise.all([
      supabase.from('kaimono_items').select('id, data').eq('list_id', list),
      supabase.from('kaimono_members').select('id, name, at').eq('list_id', list),
    ]);
    if (items.error || members.error) return json({ error: 'read failed' }, 500);
    return json({ rev: row.rev, items: items.data.map((r) => ({ id: r.id, ...r.data })), members: members.data });
  }

  if (action === 'recipe' || action === 'translate') {
    const ok = (await quota(`ai:list:${list}`, LIMITS.aiPerList)) && (await quota(`ai:ip:${ip}`, LIMITS.aiPerIp)) &&
      (await quota('ai:all', LIMITS.aiTotal));
    if (!ok) return json({ error: '今日はもう使えません。明日また試してください' }, 429);
    try {
      if (action === 'recipe') {
        const dish = str(body.dish, 40);
        const n = Math.min(20, Math.max(1, Math.round(Number(body.n) || 2)));
        if (!dish) return json({ error: '料理名がありません' }, 400);
        return json({ items: await askRecipe(dish, n) });
      }
      const names = Array.isArray(body.names)
        ? [...new Set(body.names.map((v) => str(v, 60)).filter(Boolean))].slice(0, 60)
        : [];
      if (!names.length) return json({ sv: {} });
      return json({ sv: await askTranslate(names) });
    } catch (e) {
      if (e instanceof Anthropic.RateLimitError) return json({ error: '混み合っています' }, 429);
      if (e instanceof Anthropic.APIError) console.error('anthropic', e.status, e.message);
      else console.error('ai failed', e);
      return json({ error: 'ai failed' }, 502);
    }
  }

  // Everything below writes
  if (!(await quota(`write:${ip}`, LIMITS.writesPerIp))) return json({ error: '今日はこれ以上変更できません' }, 429);
  const id = typeof body.id === 'string' && ID_RE.test(body.id) ? body.id : '';
  if (!id) return json({ error: 'bad id' }, 400);

  if (action === 'put_item') {
    const data = body.data && typeof body.data === 'object' ? cleanItem(body.data as Record<string, unknown>) : null;
    if (!data) return json({ error: 'bad item' }, 400);
    const { count } = await supabase.from('kaimono_items').select('id', { count: 'exact', head: true }).eq('list_id', list);
    if ((count ?? 0) >= LIMITS.itemsPerList) {
      const { data: exists } = await supabase.from('kaimono_items').select('id').eq('list_id', list).eq('id', id).maybeSingle();
      if (!exists) return json({ error: 'リストがいっぱいです' }, 400);
    }
    const { error } = await supabase.from('kaimono_items')
      .upsert({ list_id: list, id, data, updated_at: new Date().toISOString() });
    return error ? json({ error: 'write failed' }, 500) : json({ ok: true });
  }
  if (action === 'del_item') {
    const { error } = await supabase.from('kaimono_items').delete().eq('list_id', list).eq('id', id);
    return error ? json({ error: 'write failed' }, 500) : json({ ok: true });
  }
  if (action === 'put_member') {
    const name = str(body.name, 20);
    if (!name) return json({ error: 'bad name' }, 400);
    const { count } = await supabase.from('kaimono_members').select('id', { count: 'exact', head: true }).eq('list_id', list);
    if ((count ?? 0) >= LIMITS.membersPerList) return json({ error: 'メンバーがいっぱいです' }, 400);
    const at = typeof body.at === 'number' && Number.isFinite(body.at) ? body.at : Date.now();
    const { error } = await supabase.from('kaimono_members').upsert({ list_id: list, id, name, at });
    return error ? json({ error: 'write failed' }, 500) : json({ ok: true });
  }
  if (action === 'del_member') {
    const { error } = await supabase.from('kaimono_members').delete().eq('list_id', list).eq('id', id);
    return error ? json({ error: 'write failed' }, 500) : json({ ok: true });
  }
  return json({ error: 'unknown action' }, 400);
});
