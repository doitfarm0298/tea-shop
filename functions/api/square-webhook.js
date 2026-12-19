// Square の Webhook(決済完了のお知らせ)を受け取り、
// カード払いの注文内容とお届け先を info@doitfarm.com にメールで送ります。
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

  // 注文の商品内容を取得
  let lines = [];
  let shipping = null;
  if (payment.order_id && env.SQUARE_ACCESS_TOKEN) {
    const base = env.SQUARE_ENV === 'sandbox' ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com';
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

  // 送れなかったときはエラーを返して、Square にもう一度送ってもらう
  if (!res.ok && res.status !== 409) return json({ error: 'mail failed' }, 500);
  return json({ ok: true });
}
