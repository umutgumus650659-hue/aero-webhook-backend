const express = require('express');
const cors = require('cors');
const app = express();

app.use(cors());
app.use(express.json({ limit: '2mb' }));

const FIRESTORE_BASE_URL = 'https://firestore.googleapis.com/v1/projects/shopier-1d17c/databases/(default)/documents';

// ============================================================================
// 1. MÜKERRER İSTEK KİLİDİ, EŞZAMANLI İŞLEM KUYRUĞU & UYKU KALKANI
// ============================================================================
const processingOrdersLock = new Map();
const orderExecutionQueues = new Map();
const LOCK_TTL_MS = 3 * 60 * 1000; // 3 Dakika

setInterval(() => {
  const now = Date.now();
  for (const [key, lockTime] of processingOrdersLock.entries()) {
    if (now - lockTime > LOCK_TTL_MS) processingOrdersLock.delete(key);
  }
}, 10 * 60 * 1000);

function isOrderLocked(lockKey) {
  if (!lockKey) return false;
  const now = Date.now();
  if (processingOrdersLock.has(lockKey) && now - processingOrdersLock.get(lockKey) < LOCK_TTL_MS) {
    return true;
  }
  processingOrdersLock.set(lockKey, now);
  return false;
}

function runInOrderQueue(siparisNo, taskFn) {
  const key = String(siparisNo);
  const previousTask = orderExecutionQueues.get(key) || Promise.resolve();
  const currentTask = previousTask
    .then(() => taskFn())
    .catch((err) => console.error(`Kuyruk İşlem Hatası (${key}):`, err.message))
    .finally(() => {
      if (orderExecutionQueues.get(key) === currentTask) {
        orderExecutionQueues.delete(key);
      }
    });
  orderExecutionQueues.set(key, currentTask);
  return currentTask;
}

setInterval(() => {
  const renderUrl = process.env.RENDER_EXTERNAL_URL || `http://localhost:${process.env.PORT || 10000}`;
  fetch(`${renderUrl}/health-ping`).catch(() => {});
}, 4 * 60 * 1000);

app.get('/health-ping', (req, res) => res.status(200).send('OK'));
app.get('/', (req, res) => res.send('AERO Webhook Backend - CANLI MOD AKTİF 🟢'));
app.post('/validate-api', (req, res) => res.json({ success: true, message: 'API doğrulandı 🟢' }));

// ============================================================================
// 2. FIRESTORE YARDIMCI DÖNÜŞTÜRÜCÜLER, DERİN KOORDİNAT PARSER & GÜVENLİ MERGE
// ============================================================================
const toStr = (val) => ({ stringValue: String(val ?? '') });
const toNum = (val) => ({ doubleValue: Number(val) || 0 });
const toBool = (val) => ({ booleanValue: Boolean(val) });
const toTime = (iso) => ({ timestampValue: iso });

function parseCoordinates(data = {}, addr = {}, isletme = {}) {
  const locObj = data.location || addr.location || data.deliveryAddress?.location || {};
  const shipAddr = data.shipmentAddress || {};
  const delivAddr = data.deliveryAddress || {};

  const rawLat = 
    data.latitude ??
    data.lat ??
    addr.latitude ??
    addr.lat ??
    locObj.latitude ??
    locObj.lat ??
    delivAddr.latitude ??
    delivAddr.lat ??
    shipAddr.latitude ??
    shipAddr.lat;

  const rawLng = 
    data.longitude ??
    data.lng ??
    addr.longitude ??
    addr.lng ??
    locObj.longitude ??
    locObj.lng ??
    delivAddr.longitude ??
    delivAddr.lng ??
    shipAddr.longitude ??
    shipAddr.lng;

  const latNum = Number(rawLat);
  const lngNum = Number(rawLng);

  const validLat = (!isNaN(latNum) && latNum !== 0) ? latNum : (isletme.restoranEnlem || 41.6771);
  const validLng = (!isNaN(lngNum) && lngNum !== 0) ? lngNum : (isletme.restoranBoylam || 26.5557);

  return { lat: validLat, lng: validLng };
}

async function getIsletmeBilgileri(targetId, storeId = '', rawStoreName = '') {
  const searchId = String(targetId || storeId || '').trim();
  const fallbackName = String(rawStoreName || '').trim().toUpperCase();

  if (!searchId || searchId === 'undefined' || searchId === 'null') {
    return { isletmeEmail: '', isletmeAdi: fallbackName, restoranEnlem: 0, restoranBoylam: 0 };
  }

  const queryBody = {
    structuredQuery: {
      from: [{ collectionId: 'isletme_entegrasyonlar' }],
      where: {
        compositeFilter: {
          op: 'OR',
          filters: [
            { fieldFilter: { field: { fieldPath: 'trSupplierId' }, op: 'EQUAL', value: toStr(searchId) } },
            { fieldFilter: { field: { fieldPath: 'ysRestoranId' }, op: 'EQUAL', value: toStr(searchId) } },
            { fieldFilter: { field: { fieldPath: 'storeId' }, op: 'EQUAL', value: toStr(searchId) } }
          ]
        }
      },
      limit: 1
    }
  };

  try {
    const res = await fetch(`${FIRESTORE_BASE_URL}:runQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(queryBody)
    });

    if (res.ok) {
      const results = await res.json();
      const fields = results?.[0]?.document?.fields;
      if (fields) {
        const email = (fields.isletmeEmail?.stringValue || '').toLowerCase().trim();
        const adi = (fields.isletmeAdi?.stringValue || fields.unvan?.stringValue || fallbackName).toUpperCase();
        const enlem = Number(fields.enlem?.doubleValue || fields.enlem?.integerValue || 0);
        const boylam = Number(fields.boylam?.doubleValue || fields.boylam?.integerValue || 0);
        return { isletmeEmail: email, isletmeAdi: adi, restoranEnlem: enlem, restoranBoylam: boylam };
      }
    }
  } catch (err) {
    console.error('İşletme Firestore sorgu hatası:', err.message);
  }

  return {
    isletmeEmail: `isletme_${searchId}@aero.com`,
    isletmeAdi: fallbackName,
    restoranEnlem: 0,
    restoranBoylam: 0
  };
}

async function getIsletmeEntegrasyonByEmail(email) {
  if (!email) return null;
  const searchEmail = email.toLowerCase().trim();

  try {
    const res = await fetch(`${FIRESTORE_BASE_URL}/isletme_entegrasyonlar/${searchEmail}`);
    if (res.ok) {
      const doc = await res.json();
      const f = doc?.fields;
      if (f) {
        return {
          trSupplierId: f.trSupplierId?.stringValue || f.supplierId?.stringValue || f.trMerchantId?.stringValue || '',
          trStoreId: f.trStoreId?.stringValue || f.storeId?.stringValue || '',
          trApiKey: f.trApiKey?.stringValue || f.apiKey?.stringValue || '',
          trApiSecret: f.trApiSecret?.stringValue || f.apiSecret?.stringValue || '',
          ysRestoranId: f.ysRestoranId?.stringValue || f.restaurantId?.stringValue || '',
          ysToken: f.ysToken?.stringValue || f.token?.stringValue || ''
        };
      }
    }

    const queryBody = {
      structuredQuery: {
        from: [{ collectionId: 'isletme_entegrasyonlar' }],
        where: {
          fieldFilter: { field: { fieldPath: 'isletmeEmail' }, op: 'EQUAL', value: toStr(searchEmail) }
        },
        limit: 1
      }
    };
    const qRes = await fetch(`${FIRESTORE_BASE_URL}:runQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(queryBody)
    });
    if (qRes.ok) {
      const results = await qRes.json();
      const f = results?.[0]?.document?.fields;
      if (f) {
        return {
          trSupplierId: f.trSupplierId?.stringValue || f.supplierId?.stringValue || f.trMerchantId?.stringValue || '',
          trStoreId: f.trStoreId?.stringValue || f.storeId?.stringValue || '',
          trApiKey: f.trApiKey?.stringValue || f.apiKey?.stringValue || '',
          trApiSecret: f.trApiSecret?.stringValue || f.apiSecret?.stringValue || '',
          ysRestoranId: f.ysRestoranId?.stringValue || f.restaurantId?.stringValue || '',
          ysToken: f.ysToken?.stringValue || f.token?.stringValue || ''
        };
      }
    }
  } catch (e) {
    console.error('Entegrasyon okuma hatası:', e.message);
  }
  return null;
}

async function saveOrMergeOrder(siparisNo, incomingFields) {
  return runInOrderQueue(siparisNo, async () => {
    try {
      const safeDocId = String(siparisNo).replace(/[^a-zA-Z0-9_-]/g, '_');
      const docUrl = `${FIRESTORE_BASE_URL}/siparisler/${safeDocId}`;

      let existingFields = null;
      const existingRes = await fetch(docUrl);
      if (existingRes.ok) {
        const existingDoc = await existingRes.json();
        existingFields = existingDoc?.fields || null;
      }

      const finalFields = existingFields ? { ...existingFields } : {};

      for (const [key, valObj] of Object.entries(incomingFields)) {
        if (!valObj) continue;

        if (existingFields && (key === 'odemeTipi' || key === 'paymentType')) {
          const mevcutOdeme = (existingFields[key]?.stringValue || '').trim();
          if (mevcutOdeme !== '') {
            continue;
          }
        }

        if ('stringValue' in valObj) {
          const strVal = valObj.stringValue.trim();
          const isGeneric = ['RESTORAN', 'Trendyol Müşterisi', 'Yemeksepeti Müşterisi', 'Adres Belirtilmedi'].includes(strVal);
          if (strVal !== '' && !(isGeneric && existingFields?.[key]?.stringValue)) {
            finalFields[key] = valObj;
          } else if (!existingFields) {
            finalFields[key] = valObj;
          }
        } else if ('doubleValue' in valObj) {
          if (valObj.doubleValue !== 0 || !existingFields?.[key]?.doubleValue) {
            finalFields[key] = valObj;
          }
        } else if ('arrayValue' in valObj) {
          const hasItems = (valObj.arrayValue?.values?.length || 0) > 0;
          if (hasItems || !existingFields?.[key]?.arrayValue?.values?.length) {
            finalFields[key] = valObj;
          }
        } else {
          if (!existingFields || !(key in existingFields)) {
            finalFields[key] = valObj;
          }
        }
      }

      if (existingFields) {
        const exKurye = existingFields.kuryeId?.stringValue || '';
        const exDurum = (existingFields.durum?.stringValue || '').toLowerCase();
        const exHazir = existingFields.isHazir?.booleanValue === true;

        // MÜŞTERİ HARİTA KOORDİNAT VE ADRES KALKANI (Durum Webhook'larının Konumu Ezmesini Kesinlikle Engeller)
        if (existingFields.enlem?.doubleValue && existingFields.enlem.doubleValue !== 0) {
          finalFields.enlem = existingFields.enlem;
        }
        if (existingFields.boylam?.doubleValue && existingFields.boylam.doubleValue !== 0) {
          finalFields.boylam = existingFields.boylam;
        }
        if (existingFields.latitude?.doubleValue && existingFields.latitude.doubleValue !== 0) {
          finalFields.latitude = existingFields.latitude;
        }
        if (existingFields.longitude?.doubleValue && existingFields.longitude.doubleValue !== 0) {
          finalFields.longitude = existingFields.longitude;
        }
        if (existingFields.konum?.stringValue) {
          finalFields.konum = existingFields.konum;
        }
        if (existingFields.adres?.stringValue && !existingFields.adres.stringValue.includes('Adres Belirtilmedi')) {
          finalFields.adres = existingFields.adres;
          finalFields.address = existingFields.address;
          finalFields.teslimatAdresi = existingFields.teslimatAdresi;
        }

        if (exDurum.includes('iptal') || exDurum.includes('cancel') || exDurum.includes('unsupplied')) {
          finalFields.durum = toStr('İptal Edildi');
          finalFields.status = toStr('IPTAL');
          finalFields.havuzdaMi = toBool(false);
          finalFields.isHazir = toBool(false);
          finalFields.isWebArsiv = toBool(true);
          finalFields.kuryeId = toStr('');
          finalFields.kuryeAdi = toStr('');
        } else {
          if (exHazir) finalFields.isHazir = toBool(true);
          if (existingFields.havuzdaMi?.booleanValue === true) finalFields.havuzdaMi = toBool(true);
          if (existingFields.isWebArsiv?.booleanValue === true) finalFields.isWebArsiv = toBool(true);

          if ((exKurye && exKurye !== 'yok') || (exDurum && exDurum.toUpperCase() !== 'YENI')) {
            if (existingFields.kuryeId) finalFields.kuryeId = existingFields.kuryeId;
            if (existingFields.kuryeAdi) finalFields.kuryeAdi = existingFields.kuryeAdi;
            if (existingFields.durum) finalFields.durum = existingFields.durum;
            if (existingFields.status) finalFields.status = existingFields.status;
          }
        }
        if (existingFields.tarih) finalFields.tarih = existingFields.tarih;
        if (existingFields.createdAt) finalFields.createdAt = existingFields.createdAt;
      }

      const saveRes = await fetch(docUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: finalFields })
      });

      if (!saveRes.ok) {
        console.error(`Firestore Yazma Hatası (${safeDocId}):`, await saveRes.text());
        return false;
      }
      return true;
    } catch (e) {
      console.error('saveOrMergeOrder Hatası:', e.message);
      return false;
    }
  });
}

function parseOdemeTipi(paymentObj = {}, dataRoot = {}) {
  const orderObj = dataRoot.order || dataRoot;
  const onDeliv = paymentObj.onDelivery || {};

  const mealCard = String(
    paymentObj.mealCard ||
    paymentObj.mealCardType ||
    dataRoot.mealCard ||
    dataRoot.mealCardType ||
    orderObj.mealCard || ''
  ).trim();

  if (mealCard && !['null', 'undefined', ''].includes(mealCard.toLowerCase())) {
    return `Yemek Kartı (${mealCard.toUpperCase()})`;
  }

  const rawValues = [
    dataRoot.paymentMethod,
    dataRoot.paymentType,
    dataRoot.payment?.paymentMethod,
    dataRoot.payment?.paymentType,
    dataRoot.payment?.type,
    dataRoot.payment?.subPaymentType,
    dataRoot.payment?.subType,
    orderObj.paymentMethod,
    orderObj.paymentType,
    orderObj.payment?.paymentMethod,
    orderObj.payment?.paymentType,
    orderObj.payment?.type,
    paymentObj.paymentMethod,
    paymentObj.paymentType,
    paymentObj.type,
    paymentObj.subPaymentType,
    paymentObj.subType,
    onDeliv.paymentType,
    onDeliv.type
  ].filter(Boolean).map(v => String(v).toLowerCase().trim());

  const allText = rawValues.join(' ');

  const hasOnDeliveryFlag = 
    allText.includes('on_delivery') || 
    allText.includes('door') || 
    allText.includes('kapida') || 
    allText.includes('pay_at_door') || 
    allText.includes('pos');

  if (hasOnDeliveryFlag && (allText.includes('credit') || allText.includes('kredi') || allText.includes('card') || allText.includes('kart'))) {
    return 'Kapıda Kredi Kartı';
  }

  if (allText.includes('cash') || allText.includes('nakit')) {
    return 'Kapıda Nakit';
  }

  if (hasOnDeliveryFlag) {
    return 'Kapıda Nakit';
  }

  return 'Online Ödeme';
}

// ============================================================================
// 3. TRENDYOL GO CANLI WEBHOOK
// ============================================================================
app.post('/webhook/trendyol', async (req, res) => {
  res.status(200).json({ status: 'OK' });

  try {
    const data = req.body || {};
    const siparisNo = String(data.orderNumber || data.packageNumber || data.shipmentPackageId || data.orderId || data.id || '').trim();
    if (!siparisNo) return;

    const statusStr = String(data.packageStatus || data.status || 'CREATED').trim();
    const lockKey = `TY_${siparisNo}_${statusStr}`;
    if (isOrderLocked(lockKey)) return;

    console.log(`=== [TRENDYOL WEBHOOK: ${siparisNo} | Statü: ${statusStr}] ===`);

    if (['UnSupplied', 'Cancelled', 'Canceled'].includes(statusStr) || data.cancelInfo != null) {
      await runInOrderQueue(siparisNo, async () => {
        const safeDocId = siparisNo.replace(/[^a-zA-Z0-9_-]/g, '_');
        await fetch(`${FIRESTORE_BASE_URL}/siparisler/${safeDocId}?updateMask.fieldPaths=durum&updateMask.fieldPaths=status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: { durum: toStr('İptal Edildi'), status: toStr('IPTAL'), isHazir: toBool(false), havuzdaMi: toBool(false), isWebArsiv: toBool(true) } })
        });
      });
      return;
    }

    const supplierId = String(data.supplierId || data.merchantId || data.restaurantId || '').trim();
    const storeId = String(data.storeId || '').trim();
    const rawStoreName = data.storeName || data.sellerName || data.supplierName || '';
    const isletme = await getIsletmeBilgileri(supplierId, storeId, rawStoreName);

    const paymentObj = data.payment || {};
    const brutTutar = Number(data.totalPrice || data.grossAmount || paymentObj.totalPrice || paymentObj.price || 0);
    const indirimSum = Array.isArray(data.promotions)
      ? data.promotions.reduce((acc, p) => acc + Number(p.totalSellerAmount || p.sellerAmount || p.amount || 0), 0)
      : Number(data.totalDiscount || 0);
    const netTutar = Math.max(0, brutTutar - indirimSum);

    const customer = data.customer || {};
    const addr = data.address || data.deliveryAddress || data.shipmentAddress || {};

    const mAd = customer.firstName
      ? `${customer.firstName} ${customer.lastName || ''}`.trim()
      : String(customer.fullName || data.customerName || data.musteriAdi || '').trim();

    const mTel = String(
      data.callCenterPhone || addr.callCenterPhone || addr.phone || customer.phone || data.phone || ''
    ).trim();

    const mPin = String(
      addr.pinCode || addr.extension || customer.pinCode || customer.extension || data.pinCode || ''
    ).trim();

    // GEL-AL SİPARİŞ TESPİTİ (GEL-AL İSE ADRESE ÖZEL EKLENTİ)
    const isGelAl = 
      String(data.deliveryType || data.shipmentPackageType || '').toUpperCase().includes('PICKUP') ||
      String(data.deliveryType || data.shipmentPackageType || '').toUpperCase().includes('TAKE') ||
      data.isPickup === true ||
      data.is_pickup === true;

    let mAdres = isGelAl
      ? '🎓 GEL-AL SİPARİŞİ (Müşteri Restorandan Teslim Alacak)'
      : String(
          addr.fullAddress || addr.addressText ||
          [addr.address1, addr.address2].filter(Boolean).join(' ') ||
          [addr.street, addr.buildingNumber ? `No:${addr.buildingNumber}` : '', addr.doorNumber ? `D:${addr.doorNumber}` : ''].filter(Boolean).join(' ') ||
          ''
        ).trim();

    if (!isGelAl && (addr.addressDescription || addr.direction)) {
      mAdres += ` [Tarif: ${addr.addressDescription || addr.direction}]`;
    }
    const bolge = [addr.neighborhood, addr.district, addr.city].filter(Boolean).join(' / ');
    if (!isGelAl && bolge) mAdres += ` (${bolge})`;

    const mNot = String(data.customerNote || data.note || addr.note || addr.notes || '').trim();

    // MÜŞTERİ HARİTA KOORDİNATLARINI KUSURSUZ OKU
    const coords = parseCoordinates(data, addr, isletme);
    const lat = coords.lat;
    const lng = coords.lng;

    const odemeTipi = parseOdemeTipi(paymentObj, data);

    const rawLines = data.lines || data.packageItems || data.items || data.products || [];
    const sepetArray = [];
    const urunSatirlari = [];

    if (Array.isArray(rawLines)) {
      for (const item of rawLines) {
        const adet = Number(item.quantity || item.count || item.adet || 1);
        const isim = String(item.name || item.productName || item.title || 'Ürün').trim();
        const fiyat = Number(item.price || item.unitSellingPrice || item.unitPrice || 0);

        const modifiers = [];
        if (Array.isArray(item.modifierProducts)) {
          item.modifierProducts.forEach(m => modifiers.push(m.name || m.title || m));
        }
        if (Array.isArray(item.extraIngredients)) {
          item.extraIngredients.forEach(e => modifiers.push(`+${e.name || e}`));
        }
        if (Array.isArray(item.removedIngredients)) {
          item.removedIngredients.forEach(r => modifiers.push(`-${r.name || r}`));
        }

        const optMetni = modifiers.filter(Boolean).length > 0 ? ` (${modifiers.filter(Boolean).join(', ')})` : '';
        const tamUrunAdi = `${isim}${optMetni}`;

        sepetArray.push({
          mapValue: {
            fields: {
              isim: toStr(tamUrunAdi),
              adet: { integerValue: String(adet) },
              fiyat: toNum(fiyat)
            }
          }
        });
        urunSatirlari.push(`• ${adet}x ${tamUrunAdi}`);
      }
    }

    const urunMetni = urunSatirlari.join('\n');
    const nowIso = new Date().toISOString();

    const fields = {
      siparisNo: toStr(siparisNo),
      sistemFiltresi: toStr('AERO_WEB_OZEL'),
      isletmeEmail: toStr(isletme.isletmeEmail),
      isletmeAdi: toStr(isletme.isletmeAdi || 'RESTORAN'),
      marketAdi: toStr(isletme.isletmeAdi || 'RESTORAN'),
      supplierId: toStr(supplierId),
      storeId: toStr(storeId),
      kaynak: toStr('Trendyol'),
      kanal: toStr('Trendyol'),
      platform: toStr('TRENDYOL'),
      tutar: toNum(brutTutar),
      brutTutar: toNum(brutTutar),
      toplamTutar: toNum(netTutar > 0 ? netTutar : brutTutar),
      indirimTutari: toNum(indirimSum),
      discount: toNum(indirimSum),
      netTutar: toNum(netTutar > 0 ? netTutar : brutTutar),
      sepet: { arrayValue: { values: sepetArray } },
      durum: toStr('YENI'),
      status: toStr('YENI'),
      isGelAl: toBool(isGelAl),
      isHazir: toBool(false),
      isWebArsiv: toBool(false),
      havuzdaMi: toBool(false),
      kuryeId: toStr(''),
      kuryeAdi: toStr(''),
      musteriAdi: toStr(mAd || 'Trendyol Müşterisi'),
      customerName: toStr(mAd || 'Trendyol Müşterisi'),
      musteriTelefon: toStr(mTel),
      musteriTel: toStr(mTel),
      telefon: toStr(mTel),
      phone: toStr(mTel),
      pinKodu: toStr(mPin),
      pin: toStr(mPin),
      teslimatAdresi: toStr(mAdres || 'Adres Belirtilmedi'),
      adres: toStr(mAdres || 'Adres Belirtilmedi'),
      address: toStr(mAdres || 'Adres Belirtilmedi'),
      not: toStr(mNot),
      siparisNotu: toStr(mNot),
      odemeTipi: toStr(odemeTipi),
      paymentType: toStr(odemeTipi),
      enlem: toNum(lat),
      boylam: toNum(lng),
      latitude: toNum(lat),
      longitude: toNum(lng),
      konum: toStr(lat && lng ? `${lat}, ${lng}` : ''),
      restoranEnlem: toNum(isletme.restoranEnlem),
      restoranBoylam: toNum(isletme.restoranBoylam),
      detay: toStr(urunMetni),
      sepetDetay: toStr(urunMetni),
      urunler: toStr(urunMetni),
      tarih: toTime(nowIso),
      createdAt: toTime(nowIso)
    };

    const ok = await saveOrMergeOrder(siparisNo, fields);
    if (ok) console.log(`✅ Trendyol Siparişi İşlendi: ${siparisNo}`);
  } catch (error) {
    console.error('Trendyol Webhook Hatası:', error.message);
  }
});

// ============================================================================
// 4. YEMEKSEPETİ CANLI WEBHOOK
// ============================================================================
app.post('/webhook/yemeksepeti', async (req, res) => {
  res.status(200).json({ status: 'OK' });

  try {
    const data = req.body || {};
    const order = data.order || data;
    const siparisNo = String(order.code || order.order_code || order.shortCode || order.id || '').trim();
    if (!siparisNo) return;

    const statusStr = String(data.status || order.status || 'CREATED').trim();
    const lockKey = `YS_${siparisNo}_${statusStr}`;
    if (isOrderLocked(lockKey)) return;

    console.log(`=== [YEMEKSEPETİ WEBHOOK: ${siparisNo} | Statü: ${statusStr}] ===`);

    if (['cancelled', 'canceled', 'rejected'].includes(statusStr.toLowerCase())) {
      await runInOrderQueue(siparisNo, async () => {
        const safeDocId = siparisNo.replace(/[^a-zA-Z0-9_-]/g, '_');
        await fetch(`${FIRESTORE_BASE_URL}/siparisler/${safeDocId}?updateMask.fieldPaths=durum&updateMask.fieldPaths=status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: { durum: toStr('İptal Edildi'), status: toStr('IPTAL'), isHazir: toBool(false), havuzdaMi: toBool(false), isWebArsiv: toBool(true) } })
        });
      });
      return;
    }

    const vendorId = String(data.vendor_id || data.vendorId || data.restaurantId || order.vendor_id || order.vendor?.id || '').trim();
    const rawStoreName = data.vendorName || data.restaurantName || order.vendor_name || order.vendor?.name || '';
    const isletme = await getIsletmeBilgileri(vendorId, '', rawStoreName);

    const priceObj = order.price || data.price || {};
    const brutTutar = Number(priceObj.grand_total || priceObj.total || priceObj.pay_restaurant || 0);
    const indirimSum = Number(priceObj.discount_amount || priceObj.total_discount || 0);
    const netTutar = Math.max(0, brutTutar - indirimSum);

    const customer = order.customer || data.customer || {};
    const deliv = order.delivery || data.delivery || {};
    const addr = deliv.address || data.address || {};

    const mAd = customer.first_name
      ? `${customer.first_name} ${customer.last_name || ''}`.trim()
      : String(customer.name || customer.firstName || '').trim();

    const mTel = String(customer.phone || customer.mobile_phone || deliv.phone || '').trim();
    const mPin = String(customer.extension_code || customer.pinCode || deliv.pin_code || '').trim();

    const isGelAl = 
      String(order.delivery_type || data.delivery_type || '').toUpperCase().includes('PICKUP') ||
      String(order.delivery_type || data.delivery_type || '').toUpperCase().includes('TAKE') ||
      order.is_pickup === true ||
      data.is_pickup === true;

    let mAdres = isGelAl
      ? '🎓 GEL-AL SİPARİŞİ (Müşteri Restorandan Teslim Alacak)'
      : String(
          addr.full_address || addr.fullAddress ||
          [
            addr.street,
            addr.building_number ? `No:${addr.building_number}` : '',
            addr.floor ? `Kat:${addr.floor}` : '',
            addr.flat_number ? `D:${addr.flat_number}` : ''
          ].filter(Boolean).join(' ') ||
          ''
        ).trim();

    if (!isGelAl && (addr.delivery_instructions || addr.instructions)) {
      mAdres += ` [Tarif: ${addr.delivery_instructions || addr.instructions}]`;
    }
    const bolge = [addr.neighborhood, addr.district, addr.city].filter(Boolean).join(' / ');
    if (!isGelAl && bolge) mAdres += ` (${bolge})`;

    const mNot = String(deliv.instructions || order.comments?.customer_comment || data.notes || customer.customerNote || '').trim();

    const coords = parseCoordinates(data, addr, isletme);
    const lat = coords.lat;
    const lng = coords.lng;

    const odemeTipi = parseOdemeTipi(order.payment || data.payment || {}, order);

    const rawItems = order.products || order.items || data.products || data.items || [];
    const sepetArray = [];
    const urunSatirlari = [];

    if (Array.isArray(rawItems)) {
      for (const item of rawItems) {
        const adet = Number(item.quantity || item.count || 1);
        const isim = String(item.name || item.productName || 'Ürün').trim();
        const fiyat = Number(item.unit_price || item.paid_price || item.price || 0);

        const toppings = [];
        const rawToppings = item.selected_toppings || item.toppings || item.options || [];
        if (Array.isArray(rawToppings)) {
          rawToppings.forEach(t => toppings.push(t.name || t.title || t));
        }

        const optMetni = toppings.filter(Boolean).length > 0 ? ` (${toppings.filter(Boolean).join(', ')})` : '';
        const tamUrunAdi = `${isim}${optMetni}`;

        sepetArray.push({
          mapValue: {
            fields: {
              isim: toStr(tamUrunAdi),
              adet: { integerValue: String(adet) },
              fiyat: toNum(fiyat)
            }
          }
        });
        urunSatirlari.push(`• ${adet}x ${tamUrunAdi}`);
      }
    }

    const urunMetni = urunSatirlari.join('\n');
    const nowIso = new Date().toISOString();

    const fields = {
      siparisNo: toStr(siparisNo),
      sistemFiltresi: toStr('AERO_WEB_OZEL'),
      isletmeEmail: toStr(isletme.isletmeEmail),
      isletmeAdi: toStr(isletme.isletmeAdi || 'RESTORAN'),
      marketAdi: toStr(isletme.isletmeAdi || 'RESTORAN'),
      restaurantId: toStr(vendorId),
      kaynak: toStr('Yemeksepeti'),
      kanal: toStr('Yemeksepeti'),
      platform: toStr('YEMEKSEPETI'),
      tutar: toNum(brutTutar),
      brutTutar: toNum(brutTutar),
      toplamTutar: toNum(netTutar > 0 ? netTutar : brutTutar),
      indirimTutari: toNum(indirimSum),
      discount: toNum(indirimSum),
      netTutar: toNum(netTutar > 0 ? netTutar : brutTutar),
      sepet: { arrayValue: { values: sepetArray } },
      durum: toStr('YENI'),
      status: toStr('YENI'),
      isGelAl: toBool(isGelAl),
      isHazir: toBool(false),
      isWebArsiv: toBool(false),
      havuzdaMi: toBool(false),
      kuryeId: toStr(''),
      kuryeAdi: toStr(''),
      musteriAdi: toStr(mAd || 'Yemeksepeti Müşterisi'),
      customerName: toStr(mAd || 'Yemeksepeti Müşterisi'),
      musteriTelefon: toStr(mTel),
      musteriTel: toStr(mTel),
      telefon: toStr(mTel),
      phone: toStr(mTel),
      pinKodu: toStr(mPin),
      pin: toStr(mPin),
      teslimatAdresi: toStr(mAdres || 'Adres Belirtilmedi'),
      adres: toStr(mAdres || 'Adres Belirtilmedi'),
      address: toStr(mAdres || 'Adres Belirtilmedi'),
      not: toStr(mNot),
      siparisNotu: toStr(mNot),
      odemeTipi: toStr(odemeTipi),
      paymentType: toStr(odemeTipi),
      enlem: toNum(lat),
      boylam: toNum(lng),
      latitude: toNum(lat),
      longitude: toNum(lng),
      konum: toStr(lat && lng ? `${lat}, ${lng}` : ''),
      restoranEnlem: toNum(isletme.restoranEnlem),
      restoranBoylam: toNum(isletme.restoranBoylam),
      detay: toStr(urunMetni),
      sepetDetay: toStr(urunMetni),
      urunler: toStr(urunMetni),
      tarih: toTime(nowIso),
      createdAt: toTime(nowIso)
    };

    const ok = await saveOrMergeOrder(siparisNo, fields);
    if (ok) console.log(`✅ Yemeksepeti Siparişi İşlendi: ${siparisNo}`);
  } catch (error) {
    console.error('Yemeksepeti Webhook Hatası:', error.message);
  }
});

// ============================================================================
// 5. DURUM GÜNCELLEME & PLATFORM GERİ BİLDİRİMLERİ (ÇİFT KANAL YEDEKLİ BİLDİRİM)
// ============================================================================
async function sendTrendyolStatusUpdate(supplierId, orderId, durum, apiKeys) {
  try {
    const dLower = String(durum).toLowerCase().trim();
    let tyStatus = 'Picking';
    let reasonId = null;

    if (dLower.includes('iptal') || dLower.includes('unsupplied') || dLower.includes('red')) {
      tyStatus = 'UnSupplied';
      reasonId = 1; // Stok Yok / Tedarik Edilemedi
    } else if (dLower.includes('teslim')) {
      tyStatus = 'Delivered';
    } else if (dLower.includes('yolda') || dLower.includes('atandi') || dLower.includes('kurye') || dLower.includes('dagitim')) {
      tyStatus = 'InDelivery';
    } else if (dLower.includes('hazır') || dLower.includes('hazir') || dLower.includes('hazırlan') || dLower.includes('hazirlan') || dLower.includes('pakett') || dLower.includes('pickedup') || dLower.includes('prepared') || dLower.includes('havuz')) {
      tyStatus = 'PickedUp'; // Trendyol Resmi "Sipariş Hazırlanıp Yola Çıktı" Statüsü
    } else if (dLower.includes('kabul') || dLower.includes('onay') || dLower.includes('yeni') || dLower.includes('picking')) {
      tyStatus = 'Picking'; // Trendyol Resmi "Sipariş Kabul Edildi" Statüsü
    }

    const authHeader = 'Basic ' + Buffer.from(`${apiKeys.trApiKey}:${apiKeys.trApiSecret}`).toString('base64');
    
    const bodyObj = { supplierId: Number(supplierId), orderId: String(orderId), status: tyStatus };
    if (reasonId) bodyObj.reasonId = reasonId;

    // 1. Entegratör API Uç Noktasına Gönder
    const res1 = await fetch('https://api.tgoapis.com/integrator/order/meal/status', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': authHeader,
        'x-agentname': 'AEROKuryeSistemi',
        'x-executor-user': 'coskunsezer82@gmail.com'
      },
      body: JSON.stringify(bodyObj)
    });

    if (res1.ok) {
      console.log(`✅ Trendyol Statü Güncellendi (${orderId} -> ${tyStatus})`);
    } else {
      // 2. Yedek: Doğrudan Supplier API Gateway Uç Noktasına Gönder
      const res2 = await fetch(`https://api.trendyol.com/sapigw/suppliers/${supplierId}/meal/orders/${orderId}/status`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': authHeader,
          'x-agentname': 'AEROKuryeSistemi',
          'x-executor-user': 'coskunsezer82@gmail.com'
        },
        body: JSON.stringify({ status: tyStatus, reasonId: reasonId })
      });
      if (res2.ok) console.log(`✅ Trendyol Gateway Statü Güncellendi (${orderId} -> ${tyStatus})`);
      else console.error(`⚠️ Trendyol Statü Hatası (${orderId}):`, await res2.text());
    }
  } catch (e) {
    console.error('Trendyol Status Bildirim Hatası:', e.message);
  }
}

async function sendYemeksepetiStatusUpdate(restaurantId, orderCode, durum, apiKeys) {
  try {
    const dLower = String(durum).toLowerCase().trim();
    let ysStatus = 'in_preparation';
    if (dLower.includes('iptal') || dLower.includes('cancel') || dLower.includes('red')) ysStatus = 'cancelled';
    else if (dLower.includes('kabul') || dLower.includes('onay')) ysStatus = 'accepted';
    else if (dLower.includes('teslim')) ysStatus = 'delivered';
    else if (dLower.includes('yolda') || dLower.includes('atandi') || dLower.includes('kurye') || dLower.includes('dagitim')) ysStatus = 'in_delivery';

    console.log(`=== [YEMEKSEPETİ STATÜ GÜNCELLENİYOR: ${restaurantId} / Order: ${orderCode} -> Statü: ${ysStatus}] ===`);

    // 1. Türkiye Bölgesel Entegrasyon Uç Noktası
    const res1 = await fetch(`https://integration-middleware-tr.me.restaurant-partners.com/v2/orders/${orderCode}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKeys.ysToken}`
      },
      body: JSON.stringify({ status: ysStatus })
    });

    if (res1.ok) {
      console.log(`✅ Yemeksepeti TR Statü Güncellendi (${orderCode} -> ${ysStatus})`);
    } else {
      // 2. Yedek: Global Connect Delivery Hero Uç Noktası
      const res2 = await fetch(`https://connect.deliveryhero.com/api/v1/vendors/${restaurantId}/orders/${orderCode}/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKeys.ysToken}`
        },
        body: JSON.stringify({ status: ysStatus })
      });
      if (res2.ok) console.log(`✅ Yemeksepeti Global Statü Güncellendi (${orderCode} -> ${ysStatus})`);
      else console.error(`⚠️ Yemeksepeti Statü Hatası (${orderCode}):`, await res2.text());
    }
  } catch (e) {
    console.error('Yemeksepeti Status Bildirim Hatası:', e.message);
  }
}

// RESTORAN MESAİ AÇ / KAPA SENKRONİZASYON BİLDİRİMİ (%100 KUSURSUZ REASON ID VE ÇİFT ENDPOINT)
app.post('/update-store-status', async (req, res) => {
  try {
    const { isletmeEmail, isOpen } = req.body;
    if (!isletmeEmail) return res.status(400).json({ error: 'isletmeEmail zorunludur.' });

    const apiKeys = await getIsletmeEntegrasyonByEmail(isletmeEmail);
    if (!apiKeys || !apiKeys.trSupplierId) {
      console.error(`Mağaza durumu güncelleme hatası: ${isletmeEmail} için entegrasyon API anahtarları bulunamadı!`);
      return res.json({ success: false, message: 'Entegrasyon bulunamadı' });
    }

    const authHeader = 'Basic ' + Buffer.from(`${apiKeys.trApiKey}:${apiKeys.trApiSecret}`).toString('base64');
    const isStoreOpen = Boolean(isOpen);
    const supplierIdNum = Number(apiKeys.trSupplierId);
    const storeIdNum = Number(apiKeys.trStoreId || apiKeys.trSupplierId);

    console.log(`=== [TRENDYOL MAĞAZA DURUMU GÜNCELLENİYOR: ${supplierIdNum} / Store: ${storeIdNum} | Açık mı: ${isStoreOpen}] ===`);

    const bodyObj = {
      supplierId: supplierIdNum,
      storeId: storeIdNum,
      isOpen: isStoreOpen
    };
    if (!isStoreOpen) {
      bodyObj.reasonId = 2; // Trendyol Geçici Kapanış (Mesai Dışı) Zorunlu Nedeni
    }

    // 1. Integrator Endpoint
    const res1 = await fetch('https://api.tgoapis.com/integrator/store/meal/status', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': authHeader,
        'x-agentname': 'AEROKuryeSistemi',
        'x-executor-user': 'coskunsezer82@gmail.com'
      },
      body: JSON.stringify(bodyObj)
    });

    if (res1.ok) {
      console.log(`✅ Trendyol Mağaza Durumu Güncellendi (${supplierIdNum} -> ${isStoreOpen ? 'AÇIK' : 'KAPALI'})`);
    } else {
      // 2. Yedek: Direct Supplier Gateway Endpoint
      const bodyGateway = { isOpen: isStoreOpen };
      if (!isStoreOpen) bodyGateway.reasonId = 2;

      const res2 = await fetch(`https://api.trendyol.com/sapigw/suppliers/${supplierIdNum}/meal/store/status`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': authHeader,
          'x-agentname': 'AEROKuryeSistemi',
          'x-executor-user': 'coskunsezer82@gmail.com'
        },
        body: JSON.stringify(bodyGateway)
      });
      if (res2.ok) console.log(`✅ Trendyol Gateway Mağaza Durumu Güncellendi (${supplierIdNum} -> ${isStoreOpen ? 'AÇIK' : 'KAPALI'})`);
      else console.error(`⚠️ Trendyol Mağaza Durum Hatası (${supplierIdNum}):`, await res2.text());
    }

    return res.json({ success: true });
  } catch (error) {
    console.error('Store status hatası:', error.message);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/update-order-status', async (req, res) => {
  try {
    const { siparisId, safeDocId, durum, kanal, isletmeEmail, reasonId } = req.body;
    if (!siparisId || !durum) {
      return res.status(400).json({ error: 'siparisId ve durum parametreleri zorunludur.' });
    }

    const docKey = String(safeDocId || siparisId).replace(/[^a-zA-Z0-9_-]/g, '_');
    const isHazir = durum.toLowerCase().includes('hazır') || durum.toLowerCase().includes('hazirlan');

    let updateUrl = `${FIRESTORE_BASE_URL}/siparisler/${docKey}?updateMask.fieldPaths=durum&updateMask.fieldPaths=status`;
    const fields = { durum: toStr(durum), status: toStr(durum) };

    if (isHazir) {
      updateUrl += '&updateMask.fieldPaths=isHazir';
      fields.isHazir = toBool(true);
    }

    await fetch(updateUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields })
    });

    if (isletmeEmail && kanal) {
      getIsletmeEntegrasyonByEmail(isletmeEmail).then(apiKeys => {
        if (!apiKeys) return;
        const kLower = String(kanal).toLowerCase();
        if (kLower.includes('trendyol') && apiKeys.trSupplierId && apiKeys.trApiKey) {
          sendTrendyolStatusUpdate(apiKeys.trSupplierId, siparisId, durum, apiKeys);
        } else if (kLower.includes('yemeksepeti') && apiKeys.ysRestoranId && apiKeys.ysToken) {
          sendYemeksepetiStatusUpdate(apiKeys.ysRestoranId, siparisId, durum, apiKeys);
        }
      }).catch(() => {});
    }

    return res.json({ success: true });
  } catch (error) {
    console.error('Durum Güncelleme Hatası:', error.message);
    return res.status(500).json({ error: error.message });
  }
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
  console.log(`AERO Backend ${PORT} portunda canlı ve tam dinamik modda çalışıyor 🚀`);
});
