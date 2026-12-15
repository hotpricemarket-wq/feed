// ====== НАСТРОЙКИ ======
// Ссылка на исходный фид (YML/XML)
const SOURCE_URL = 'https://dropt.in.ua/index.php?route=export/prom&markup=75&ids=uniq';

// Какой тег считать кодом товара
const CODE_TAG = 'vendorCode';

// Что добавлять перед кодом
const CODE_PREFIX = '00';

// Как убирать копейки: 'round' — математически (199.50 → 200),
// 'floor' — всегда вниз (199.99 → 199), 'ceil' — всегда вверх (199.01 → 200)
const ROUNDING = 'round';

// Вложить группы поставщика внутрь одной главной группы на Prom. false — оставить как у поставщика
const ROOT_CATEGORY = true;
// Название главной группы
const ROOT_CATEGORY_NAME = 'Новинки';
// Её ID в фиде (любое число, которого нет у поставщика; не меняйте после первого импорта)
const ROOT_CATEGORY_ID = '900000001';
// true  — сохранить всё дерево поставщика: «Новинки» → «Товари для дому» → «Машинки від катишків»
// false — все группы поставщика сразу внутри «Новинок», без промежуточных уровней
const KEEP_SUPPLIER_TREE = true;

// Скидка: старая (зачёркнутая) цена = розничная цена + эта сумма, грн. 0 — выключить
const DISCOUNT_UAH = 100;
// ========================

// Скрипт для GitHub Actions: скачивает фид поставщика, обрабатывает его по частям
// и сохраняет готовый фид в public/feed.xml (его публикует GitHub Pages).

import { mkdirSync, createWriteStream } from 'node:fs';

async function main() {
  const res = await fetch(SOURCE_URL, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok || !res.body) throw new Error('Не удалось загрузить исходный фид: ' + res.status);
  mkdirSync('public', { recursive: true });
  const file = createWriteStream('public/feed.tmp');
  const write = (s) => new Promise((ok, fail) => {
    if (!s) return ok();
    file.write(s, 'utf8', (e) => (e ? fail(e) : ok()));
  });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  let headerDone = false;
  let offers = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += value;
    if (!headerDone) {
      const end = buf.indexOf('</categories>');
      const off = buf.indexOf('<offers');
      if (end >= 0) {
        const cut = end + '</categories>'.length;
        await write(transformHeader(buf.slice(0, cut)));
        buf = buf.slice(cut); headerDone = true;
      } else if (off >= 0) {
        await write(transformHeader(buf.slice(0, off)));
        buf = buf.slice(off); headerDone = true;
      } else continue;
    }
    const last = buf.lastIndexOf('</offer>');
    if (last >= 0) {
      const cut = last + '</offer>'.length;
      const piece = buf.slice(0, cut);
      offers += (piece.match(/<offer\b/g) || []).length;
      await write(transformOffers(piece));
      buf = buf.slice(cut);
    }
  }
  if (!headerDone) buf = transformHeader(buf);
  await write(transformOffers(buf));
  await new Promise((ok) => file.end(ok));
  if (offers === 0) throw new Error('В фиде нет товаров — старый фид не заменяю');
  const { renameSync, writeFileSync } = await import('node:fs');
  renameSync('public/feed.tmp', 'public/feed.xml');
  writeFileSync('public/index.html', '<!doctype html><meta charset="utf-8"><p>Фид: <a href="feed.xml">feed.xml</a> · товаров: ' + offers + ' · обновлён: ' + new Date().toISOString() + '</p>');
  console.log('Готово, товаров:', offers);
}

function transformHeader(s) {
  // отдаём в UTF-8
  s = s.replace(/(<\?xml[^>]*encoding=["'])[^"']+(["'])/i, '$1UTF-8$2');
  if (!ROOT_CATEGORY) return s;
  return s.replace(/<categories>([\s\S]*?)<\/categories>/i, (all, inner) => {
    const lines = [];
    for (const m of inner.matchAll(/<category\b([^>]*)>([\s\S]*?)<\/category>/gi)) {
      const attrs = m[1];
      const name = m[2];
      if (!/\bid=["'][^"']+["']/i.test(attrs)) continue;
      const hasParent = /\bparentId=["'][^"']+["']/i.test(attrs);
      if (KEEP_SUPPLIER_TREE) {
        // верхние группы поставщика вешаем на «Новинки», вложенные оставляем как есть
        const newAttrs = hasParent ? attrs : attrs + ' parentId="' + ROOT_CATEGORY_ID + '"';
        lines.push('<category' + newAttrs + '>' + name + '</category>');
      } else {
        const cleanAttrs = attrs.replace(/\s*\bparentId=["'][^"']*["']/i, '');
        lines.push('<category' + cleanAttrs + ' parentId="' + ROOT_CATEGORY_ID + '">' + name + '</category>');
      }
    }
    const root = '<category id="' + ROOT_CATEGORY_ID + '">' + escapeXml(ROOT_CATEGORY_NAME) + '</category>';
    return '<categories>\n      ' + [root].concat(lines).join('\n      ') + '\n    </categories>';
  });
}

const CODE_RE = new RegExp('<' + CODE_TAG + '>\\s*([^<]*?)\\s*</' + CODE_TAG + '>', 'g');

function transformOffers(xml) {
  if (!xml) return xml;
  // 1. Префикс перед кодом
  xml = xml.replace(CODE_RE, (m, code) =>
    code === '' ? m : '<' + CODE_TAG + '>' + CODE_PREFIX + code + '</' + CODE_TAG + '>'
  );
  // 2. Без копеек во всех ценах (price, oldprice, price_old, price_promo, price_opt и т. п.)
  xml = xml.replace(/<([\w:-]*price[\w:-]*)>\s*([\d\s.,]+?)\s*<\/\1>/gi,
    (m, tag, value) => '<' + tag + '>' + roundPrice(value) + '</' + tag + '>'
  );
  // 3. Оптовые цены Prom: <prices><price><value>…</value>…</price></prices>
  xml = xml.replace(/<prices>[\s\S]*?<\/prices>/gi, (block) =>
    block.replace(/<value>\s*([\d\s.,]+?)\s*<\/value>/gi,
      (m, value) => '<value>' + roundPrice(value) + '</value>')
  );
  // 4. Скидка: старая цена = розничная + DISCOUNT_UAH
  if (DISCOUNT_UAH > 0) {
    xml = xml.replace(/<offer\b[\s\S]*?<\/offer>/gi, (offer) => {
      const outside = offer.replace(/<prices>[\s\S]*?<\/prices>/gi, '');
      const pm = outside.match(/<price>\s*(\d+)\s*<\/price>/i);
      if (!pm) return offer;
      const oldPrice = Number(pm[1]) + DISCOUNT_UAH;
      let o = offer.replace(/\s*<oldprice>[^<]*<\/oldprice>/gi, '');
      let done = false;
      return o.replace(/<prices>[\s\S]*?<\/prices>|<price>\s*\d+\s*<\/price>/gi, (m) => {
        if (done || /^<prices>/i.test(m)) return m;
        done = true;
        return m + '\n        <oldprice>' + oldPrice + '</oldprice>';
      });
    });
  }
  return xml;
}

function roundPrice(value) {
  const n = parseFloat(value.replace(/\s/g, '').replace(',', '.'));
  if (isNaN(n)) return value;
  return String(Math[ROUNDING](n));
}

function escapeXml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

main().catch((e) => { console.error(e); process.exit(1); });
