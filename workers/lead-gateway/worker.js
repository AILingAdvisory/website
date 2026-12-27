import { EmailMessage } from 'cloudflare:email';

const ALLOWED_ORIGINS = new Set([
  'https://www.ailingadvisory.com',
  'https://ailingadvisory.com',
]);

const RATE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const RATE_MAX_REQUESTS = 5;
const ipHits = new Map();

function isAllowedOrigin(origin) {
  if (!origin) return true; // Non-browser / direct server check
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  return false;
}

function buildCorsHeaders(origin) {
  const allowOrigin = origin && isAllowedOrigin(origin)
    ? origin
    : 'https://www.ailingadvisory.com';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}

function checkRateLimit(ip) {
  if (!ip || ip === 'Unknown') return true;
  const now = Date.now();
  const recent = (ipHits.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_REQUESTS) {
    ipHits.set(ip, recent);
    return false;
  }
  recent.push(now);
  ipHits.set(ip, recent);
  if (ipHits.size > 500) {
    for (const [k, v] of ipHits.entries()) {
      if (v.every((ts) => now - ts >= RATE_WINDOW_MS)) ipHits.delete(k);
    }
  }
  return true;
}

function sanitizeStr(val, maxLen) {
  if (typeof val !== 'string') return '';
  return val.replace(/[\r\n\u0000-\u001f]+/g, ' ').trim().slice(0, maxLen);
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const corsHeaders = buildCorsHeaders(origin);

    if (request.method === 'OPTIONS') {
      if (origin && !isAllowedOrigin(origin)) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    if (url.pathname !== '/api/lead' && url.pathname !== '/') {
      return new Response(JSON.stringify({ error: 'Endpoint not found' }), {
        status: 404,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (request.method !== 'POST') {
      return new Response(JSON.stringify({
        status: 'ok',
        service: 'PEARL Institutional Lead Gateway',
        version: '2026.3',
      }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // 1. Strict Origin enforcement for browser POSTs
    if (origin && !isAllowedOrigin(origin)) {
      return new Response(JSON.stringify({ success: false, error: 'Forbidden origin' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // 2. Payload size guard (max 16 KB)
    const contentLength = Number(request.headers.get('content-length') || 0);
    if (contentLength > 16384) {
      return new Response(JSON.stringify({ success: false, error: 'Payload too large' }), {
        status: 413,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const ip = request.headers.get('cf-connecting-ip') || 'Unknown';
    if (!checkRateLimit(ip)) {
      return new Response(JSON.stringify({ success: false, error: 'Rate limit exceeded. Please try again later.' }), {
        status: 429,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    try {
      const rawBody = await request.text();
      if (rawBody.length > 16384) {
        return new Response(JSON.stringify({ success: false, error: 'Payload too large' }), {
          status: 413,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      const data = JSON.parse(rawBody);

      // 3. Silent honeypot trap — discard automated bot submissions without alerting downstream channels
      if (data && (data.website || data._hp || data._honey)) {
        return new Response(JSON.stringify({
          success: true,
          leadId: 'PEARL-ACCEPTED',
          status: 'DISPATCHED_TO_EXECUTIVE_DESK',
        }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // 4. Strict field validation & length clamping
      const name = sanitizeStr(data?.name, 120);
      const email = sanitizeStr(data?.email, 180);
      const institution = sanitizeStr(data?.institution, 160);
      const role = sanitizeStr(data?.role, 120) || 'Unspecified';
      const message = typeof data?.message === 'string'
        ? data.message.replace(/\u0000/g, '').trim().slice(0, 2000)
        : '';

      if (!name || !institution || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Valid name, institutional email, and company are required.',
        }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const focusList = Array.isArray(data?.focus)
        ? data.focus.map((x) => sanitizeStr(String(x), 100)).filter(Boolean).slice(0, 10)
        : (typeof data?.focus === 'string' ? [sanitizeStr(data.focus, 160)].filter(Boolean) : []);
      const focusSummary = focusList.length > 0 ? focusList.join(', ') : 'General AI Governance';

      const leadId = 'PEARL-' + crypto.randomUUID().slice(0, 8).toUpperCase();
      const timestamp = new Date().toISOString();
      const country = request.cf?.country || request.headers.get('cf-ipcountry') || 'Unknown';
      const city = request.cf?.city || 'Unknown';

      const dispatchResults = {
        feishu: false,
        email: false,
        fallback: false,
      };

      // 1. Dispatch Real-time Feishu Interactive Card (configured strictly via Wrangler secrets/vars)
      const feishuAppId = env.FEISHU_APP_ID;
      const feishuAppSecret = env.FEISHU_SECRET_KEY || env.FEISHU_APP_SECRET;
      const feishuChatId = env.FEISHU_CHAT_ID;

      const feishuPromise = (async () => {
        if (!feishuAppId || !feishuAppSecret || !feishuChatId) return;
        try {
          const authRes = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
              app_id: feishuAppId,
              app_secret: feishuAppSecret,
            }),
          });
          const authData = await authRes.json();
          if (!authData.tenant_access_token) {
            console.error('Feishu token error:', authData);
            return;
          }

          const cardPayload = {
            receive_id: feishuChatId,
            msg_type: 'interactive',
            content: JSON.stringify({
              config: { wide_screen_mode: true },
              header: {
                title: {
                  tag: 'plain_text',
                  content: `🚨 PEARL 机构客户留资通知 [${leadId}]`,
                },
                template: 'turquoise',
              },
              elements: [
                {
                  tag: 'div',
                  fields: [
                    { is_short: true, text: { tag: 'lark_md', content: `**👤 客户姓名:**\n${name}` } },
                    { is_short: true, text: { tag: 'lark_md', content: `**🏢 所属机构:**\n${institution}` } },
                    { is_short: true, text: { tag: 'lark_md', content: `**💼 职务角色:**\n${role}` } },
                    { is_short: true, text: { tag: 'lark_md', content: `**✉️ 企业邮箱:**\n[${email}](mailto:${email})` } },
                    { is_short: false, text: { tag: 'lark_md', content: `**🎯 关注重点:**\n${focusSummary}` } },
                  ],
                },
                { tag: 'hr' },
                {
                  tag: 'div',
                  text: {
                    tag: 'lark_md',
                    content: `**💬 目标 AI 场景 / 业务诉求:**\n${message || '未提供附加说明'}`,
                  },
                },
                {
                  tag: 'note',
                  elements: [
                    {
                      tag: 'plain_text',
                      content: `审计编号: ${leadId} | 来源: www.ailingadvisory.com | 协议: Mutual NDA Protected | 地理: ${city}, ${country} | 时间: ${timestamp}`,
                    },
                  ],
                },
              ],
            }),
          };

          const sendRes = await fetch('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Authorization': `Bearer ${authData.tenant_access_token}`,
            },
            body: JSON.stringify(cardPayload),
          });
          const sendData = await sendRes.json();
          if (sendData.code === 0) {
            dispatchResults.feishu = true;
          } else {
            console.error('Feishu send message error:', sendData);
          }
        } catch (err) {
          console.error('Feishu exception:', err);
        }
      })();

      // 2. Dispatch Email via Native Cloudflare Send Email Binding
      const targetEmail = env.TARGET_EMAIL_SECONDARY || 'contact@ailingadvisory.com';
      const emailPromise = (async () => {
        if (env.SEND_EMAIL) {
          try {
            const rawEmail = [
              'From: "PEARL — AI LING ADVISORY" <contact@ailingadvisory.com>',
              `To: "AI LING Executive Desk" <${targetEmail}>`,
              `Subject: [PEARL Compilation Request] ${name} - ${institution} (${leadId})`,
              'MIME-Version: 1.0',
              'Content-Type: text/plain; charset=UTF-8',
              '',
              `NEW INSTITUTIONAL COMPILATION REQUEST [${leadId}]`,
              '================================================================',
              `Name:             ${name}`,
              `Institution:      ${institution}`,
              `Role:             ${role}`,
              `Institutional Em: ${email}`,
              `Primary Focus:    ${focusSummary}`,
              `Specific Notes:   ${message || 'Complimentary First Regulatory Compilation'}`,
              '================================================================',
              `Audit Reference:  ${leadId}`,
              `Timestamp:        ${timestamp}`,
              `Visitor Origin:   ${city}, ${country}`,
              '================================================================',
            ].join('\r\n');

            const emailMsg = new EmailMessage(
              'contact@ailingadvisory.com',
              targetEmail,
              rawEmail
            );
            await env.SEND_EMAIL.send(emailMsg);
            dispatchResults.email = true;
          } catch (err) {
            console.error('Native Send Email failed:', err);
          }
        }
      })();

      // 3. Fallback FormSubmit only if both primary channels fail
      await Promise.allSettled([feishuPromise, emailPromise]);
      if (!dispatchResults.feishu && !dispatchResults.email) {
        const fallbackPromise = (async () => {
          try {
            await fetch('https://formsubmit.co/ajax/contact@AILingAdvisory.com', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'Origin': 'https://www.ailingadvisory.com',
                'Referer': 'https://www.ailingadvisory.com/',
              },
              body: JSON.stringify({
                _subject: `[PEARL Compilation Request] ${name} - ${institution} (${leadId})`,
                leadId,
                name,
                institution,
                role,
                email,
                focus: focusSummary,
                message,
                timestamp,
                country,
                city,
              }),
            });
            dispatchResults.fallback = true;
          } catch (e) {
            console.error('FormSubmit fallback error:', e);
          }
        })();
        if (ctx && typeof ctx.waitUntil === 'function') {
          ctx.waitUntil(fallbackPromise);
        }
      }

      return new Response(JSON.stringify({
        success: true,
        leadId,
        timestamp,
        dispatchResults,
        status: 'DISPATCHED_TO_EXECUTIVE_DESK',
      }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    } catch (err) {
      return new Response(JSON.stringify({ success: false, error: 'Invalid request payload' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
  },
};
