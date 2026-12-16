// Cloudflare Worker: приёмник заказов для сайта «Русские деревянные ложки».
// Заказы хранятся в KV (привязка ORDERS), админка читает их по ключу ADMIN_KEY.
// Переменные окружения:
//   CONTENT_URL    — https://USERNAME.github.io/REPO/content.json
//   ADMIN_KEY      — длинный случайный ключ для чтения заказов (секрет)
//   ALLOWED_ORIGIN — необязательно: https://USERNAME.github.io (ограничение CORS)
// Привязка KV:
//   ORDERS         — namespace для заказов

const PRODUCT_ID = 'spoons';

export default {
  async fetch(request, env) {
    const origin = env.ALLOWED_ORIGIN || '*';
    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
      'Access-Control-Max-Age': '86400'
    };

    const send = (result) => new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: {
        ...cors,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    });

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);

    try {
      if (request.method === 'GET' && url.pathname === '/health') {
        return send({ status: 200, body: { ok: true } });
      }
      if (request.method === 'GET' && url.pathname === '/orders') {
        return send(await listOrders(request, env));
      }
      if (request.method === 'POST' && (url.pathname === '/' || url.pathname === '/order')) {
        return send(await createOrder(request, env));
      }
      return send({ status: 404, body: { ok: false, error: 'Не найдено.' } });
    } catch (error) {
      console.error('Worker error:', error && (error.stack || error.message || error));
      return send({ status: 500, body: { ok: false, error: 'Внутренняя ошибка сервера. Попробуйте позже.' } });
    }
  }
};

function fail(status, error) {
  return { status, body: { ok: false, error } };
}

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function makeOrderId() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const suffix = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `ORD-${date}-${suffix}`;
}

async function getProduct(env) {
  if (!env.CONTENT_URL) {
    return fail(500, 'Приёмник заказов не настроен: нет CONTENT_URL.');
  }
  let response;
  try {
    response = await fetch(env.CONTENT_URL, {
      headers: { 'Accept': 'application/json' }
    });
  } catch (error) {
    return fail(503, 'Не удалось получить цену товара. Попробуйте позже.');
  }
  if (!response.ok) {
    return fail(503, 'Сайт временно недоступен. Попробуйте оформить заказ позже.');
  }
  let content;
  try {
    content = await response.json();
  } catch (error) {
    return fail(503, 'Не удалось проверить цену товара. Попробуйте позже.');
  }
  const product = content && content.product;
  const price = product && Number(product.price);
  if (!product || typeof product.name !== 'string' || !product.name.trim() ||
      !Number.isFinite(price) || !Number.isInteger(price) || price < 0) {
    return fail(503, 'Не удалось проверить цену товара. Попробуйте позже.');
  }
  return { ok: true, name: product.name.trim(), price };
}

async function createOrder(request, env) {
  if (!env.ORDERS) {
    return fail(500, 'Приёмник заказов не настроен: нет KV-хранилища ORDERS.');
  }

  const raw = await request.text();
  if (raw.length > 20000) {
    return fail(413, 'Слишком большой запрос.');
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (error) {
    return fail(400, 'Некорректный формат запроса.');
  }

  const customer = payload && payload.customer;
  if (!customer || typeof customer !== 'object') {
    return fail(400, 'Не переданы данные покупателя.');
  }

  const name = clean(customer.name);
  const phone = clean(customer.phone);
  const email = clean(customer.email);
  const address = clean(customer.address);

  if (name.length < 2 || name.length > 200) return fail(400, 'Проверьте ФИО.');
  const digits = phone.replace(/\D/g, '');
  if (phone.length < 5 || phone.length > 40 || digits.length < 6 || digits.length > 20) {
    return fail(400, 'Проверьте телефон.');
  }
  if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return fail(400, 'Проверьте адрес почты.');
  }
  if (address.length < 5 || address.length > 1000) {
    return fail(400, 'Проверьте адрес доставки.');
  }

  const items = Array.isArray(payload.items) ? payload.items : [];
  if (!items.length || items.length > 10) {
    return fail(400, 'Корзина пуста.');
  }

  let qty = 0;
  for (const item of items) {
    if (!item || item.id !== PRODUCT_ID) {
      return fail(400, 'В заказе есть неизвестный товар.');
    }
    const itemQty = Number(item.qty);
    if (!Number.isInteger(itemQty) || itemQty < 1 || itemQty > 99) {
      return fail(400, 'Проверьте количество товара.');
    }
    qty += itemQty;
  }
  if (qty > 99) {
    return fail(400, 'Слишком много товара в одном заказе (максимум 99 шт.).');
  }

  const product = await getProduct(env);
  if (!product.ok) {
    return { status: product.status, body: product.body };
  }

  const id = makeOrderId();
  const order = {
    id,
    createdAt: new Date().toISOString(),
    status: 'new',
    customer: { name, phone, email, address },
    items: [{ id: PRODUCT_ID, name: product.name, price: product.price, qty }],
    total: product.price * qty,
    currency: 'RUB'
  };

  await env.ORDERS.put('order:' + id, JSON.stringify(order));
  return { status: 201, body: { ok: true, id } };
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const max = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < max; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

async function listOrders(request, env) {
  if (!env.ADMIN_KEY) {
    return fail(500, 'Ключ администратора (ADMIN_KEY) не настроен.');
  }
  const provided = request.headers.get('X-Admin-Key') || '';
  if (!timingSafeEqual(provided, env.ADMIN_KEY)) {
    return fail(401, 'Неверный ключ администратора.');
  }
  if (!env.ORDERS) {
    return fail(500, 'Приёмник заказов не настроен: нет KV-хранилища ORDERS.');
  }

  const keys = [];
  let cursor;
  do {
    const page = await env.ORDERS.list({ prefix: 'order:', cursor, limit: 1000 });
    keys.push(...page.keys);
    cursor = page.list_complete ? null : page.cursor;
    if (keys.length >= 5000) break;
  } while (cursor);

  const orders = [];
  for (let i = 0; i < keys.length; i += 50) {
    const chunk = keys.slice(i, i + 50);
    const values = await Promise.all(chunk.map((key) => env.ORDERS.get(key.name)));
    for (const value of values) {
      if (!value) continue;
      try {
        const order = JSON.parse(value);
        if (order && order.id) orders.push(order);
      } catch (error) { /* skip broken record */ }
    }
  }

  orders.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return { status: 200, body: { ok: true, orders } };
}
