// Square の Webhook(決済完了のお知らせ)を受け取り、
// カード払いの注文内容とお届け先を info@doitfarm.com にメールで送ります。
// あわせて、Square のお客様情報にお届け先の住所を保存します(アプリから見られるように)。
//
// 必要な環境変数(Cloudflare Pages の Settings → Variables and secrets):
//   SQUARE_WEBHOOK_SIGNATURE_KEY … Square の Webhook の「署名キー」(新しく設定・Secret)
//   SQUARE_ACCESS_TOKEN          … 注文の商品内容を取得するため(設定済み)
//   RESEND_API_KEY               … メール送信用(設定済み)
//   SQUARE_ENV                   … "sandbox" のときだけテスト環境(通常は未設定)
//
// Square 側の Webhook の送信先URLは、必ず下の WEBHOOK_URL と完全に同じにしてください。

const WEBHOOK_URL = 'https://doitfarm.com/api/square-webhook';
const SHOP_EMAIL = 'info@doitfarm.com';
const FROM = 'DOIT!FARM! <info@doitfarm.com>';
const SQUARE_VERSION = '2025-01-23';

const yen = (n) => '¥' + Number(n || 0).toLocaleString('ja-JP');
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

const PREFECTURES = ['北海道','青森県','岩手県','宮城県','秋田県','山形県','福島県','茨城県','栃木県','群馬県','埼玉県','千葉県','東京都','神奈川県','新潟県','富山県','石川県','福井県','山梨県','長野県','岐阜県','静岡県','愛知県','三重県','滋賀県','京都府','大阪府','兵庫県','奈良県','和歌山県','鳥取県','島根県','岡山県','広島県','山口県','徳島県','香川県','愛媛県','高知県','福岡県','佐賀県','長崎県','熊本県','大分県','宮崎県','鹿児島県','沖縄県'];

// メモの「〒xxx-xxxx 都道府県…」の行を、Square の住所の形に分ける
function parseAddress(line) {
  const m = String(line || '').trim().match(/^〒?\s*(\d{3}-?\d{4})\s*(.+)$/);
  if (!m) return null;
  const postal = m[1].includes('-') ? m[1] : m[1].slice(0, 3) + '-' + m[1].slice(3);
  let rest = m[2].trim();
  const pref = PREFECTURES.find((p) => rest.startsWith(p)) || '';
  if (pref) rest = rest.slice(pref.length);
  const sp = rest.search(/\s/);
  const line1 = (sp > 0 ? rest.slice(0, sp) : rest).trim();
  const line2 = (sp > 0 ? rest.slice(sp) : '').trim();
  if (!line1) return null;
  return {
    postal_code: postal,
    ...(pref ? { administrative_district_level_1: pref } : {}),
    address_line_1: line1,
    ...(line2 ? { address_line_2: line2 } : {}),
    country: 'JP',
  };
}

// お客様情報(Square の「顧客」)に住所を入れる。アプリから住所を見られるように
async function saveCustomerAddress(env, base, customerId, address) {
  if (!customerId || !address || !env.SQUARE_ACCESS_TOKEN) return;
  // 決済の直後はお客様情報がまだできていないことがあるので、少し待って再挑戦
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(`${base}/v2/customers/${encodeURIComponent(customerId)}`, {
        method: 'PUT',
        headers: {
          'Authorization': 'Bearer ' + env.SQUARE_ACCESS_TOKEN,
          'Square-Version': SQUARE_VERSION,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ address }),
      });
      if (res.ok) return;
      if (res.status !== 404) return;
    } catch (e) {
      return;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

// Square の署名を確認(本物の Square からの通知かどうか)
async function isValidSignature(rawBody, signature, key, url) {
  if (!signature || !key) return false;
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(url + rawBody));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

export async function onRequestPost({ request, env }) {
  const rawBody = await request.text();
  const signature = request.headers.get('x-square-hmacsha256-signature');
  const url = env.SQUARE_WEBHOOK_URL || WEBHOOK_URL;

  if (!(await isValidSignature(rawBody, signature, env.SQUARE_WEBHOOK_SIGNATURE_KEY, url))) {
    return json({ error: 'invalid signature' }, 401);
  }

  let event;
  try { event = JSON.parse(rawBody); } catch (e) { return json({ ok: true, skipped: 'bad json' }); }

  const payment = event && event.data && event.data.object && event.data.object.payment;
  if (!payment) return json({ ok: true, skipped: 'not a payment' });

  // 決済が完了したものだけ
  if (payment.status !== 'COMPLETED') return json({ ok: true, skipped: 'not completed' });

  // ネットショップの注文だけ(サイトの注文には必ず「【お届け先】」のメモが付いています)
  const note = String(payment.note || '');
  if (!note.startsWith('【お届け先】')) return json({ ok: true, skipped: 'not a web order' });

  const base = env.SQUARE_ENV === 'sandbox' ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com';

  // 注文の商品内容を取得
  let lines = [];
  let shipping = null;
  if (payment.order_id && env.SQUARE_ACCESS_TOKEN) {
    try {
      const res = await fetch(`${base}/v2/orders/${encodeURIComponent(payment.order_id)}`, {
        headers: {
          'Authorization': 'Bearer ' + env.SQUARE_ACCESS_TOKEN,
          'Square-Version': SQUARE_VERSION,
        },
      });
      if (res.ok) {
        const data = await res.json();
        const order = data.order || {};
        lines = (order.line_items || []).map((li) => {
          const name = String(li.name || '商品').replace(/(通販)$/, '').trim();
          return `・${name} × ${li.quantity}  ${yen(li.total_money && li.total_money.amount)}`;
        });
        const fee = (order.service_charges || []).find((s) => s.name === '送料')
          || (order.line_items || []).find((li) => li.name === '送料');
        if (fee) shipping = (fee.total_money || fee.applied_money || {}).amount;
      }
    } catch (e) {
      // 商品内容が取れなくても、お届け先だけは必ず送る
    }
  }

  const noteLines = note.split('\n');
  const customerName = (noteLines[1] || '').trim();
  const total = payment.total_money ? payment.total_money.amount : (payment.amount_money || {}).amount;
  const created = new Date(payment.created_at || Date.now())
    .toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', dateStyle: 'medium', timeStyle: 'short' });

  const text = [
    'カード払いの注文が入りました。',
    '',
    `日時: ${created}`,
    `決済ID: ${payment.id}`,
    '',
    '【ご注文内容】',
    ...(lines.length ? lines : ['(商品内容はSquareの取引画面でご確認ください)']),
    '',
    shipping !== null ? `送料: ${shipping === 0 ? '無料' : yen(shipping)}` : null,
    `合計: ${yen(total)}(税込・決済済み)`,
    '',
    ...noteLines,
    '',
    payment.receipt_url ? `レシート: ${payment.receipt_url}` : null,
    'Squareの取引: https://app.squareup.com/dashboard/sales/transactions',
    '',
    '発送したら https://doitfarm.com/ship.html から発送連絡を送ってください。',
  ].filter((l) => l !== null).join('\n');

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + env.RESEND_API_KEY,
      'Content-Type': 'application/json',
      // 同じ決済の通知が何度来ても、メールは1通だけ
      'Idempotency-Key': 'square-payment-' + payment.id,
    },
    body: JSON.stringify({
      from: FROM,
      to: [SHOP_EMAIL],
      reply_to: payment.buyer_email_address || undefined,
      subject: `【カード決済】新しいご注文(${customerName ? customerName + ' 様・' : ''}${yen(total)})`,
      text,
    }),
  });

  // お客様情報に住所を保存(失敗しても注文メールには影響しない)
  await saveCustomerAddress(env, base, payment.customer_id, parseAddress(noteLines[2]));

  // 送れなかったときはエラーを返して、Square にもう一度送ってもらう
  if (!res.ok && res.status !== 409) return json({ error: 'mail failed' }, 500);
  return json({ ok: true });
}
