// Live shop prices (flash sales, happy hours and the price rules set in HQ).
const { col } = require('./db');
const { daysLeft, clearanceText } = require('./expiry');
const { round2 } = require('./money');

// Shoppers never see cost prices or internal alert markers.
const PRIVATE_FIELDS = ['buyingPrice', 'cost', 'alertedOutAt', 'alertedLowAt', 'alertedExpiryAt', 'alertedExpiredAt', 'supplierId', 'taxCategory'];
const publicProduct = (p) => { const out = { ...p }; for (const k of PRIVATE_FIELDS) delete out[k]; return out; };

// The expiry sale that covers an item, at the percentage the owner set in HQ.
// Each one starts a number of days before the date (-1 = the day after it) and
// stays on after it. Only one applies: the one that starts closest to the date, then the newest.
const expirySaleFor = (rules, left) => {
  if (left === null) return null;
  const startsAt = (r) => Number(r.conditionValue) || 0;
  const covering = rules.filter(r => r.type === 'expiry' && r.discountPercent > 0 && left <= startsAt(r));
  covering.sort((a, b) => startsAt(a) - startsAt(b) || new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  return covering[0] || null;
};

// A sale price on whole-shilling goods stays in whole shillings. Goods priced in
// cents (12.50 each, 0.40 a gram) keep their cents.
const roundPrice = (price, normal) => {
  const whole = Number.isInteger(Number(normal)) && price >= 1;
  return whole ? Math.round(price) : round2(price);
};

// Every product the shop sells, at the price the customer is SHOWN (flash
// sales and price rules applied). Checkout charges the same price, so the
// display and the bill can no longer disagree.
// Without photos: pricing a basket shouldn't read every photo in the shop.
const pricedCatalog = async () => applyPricingRules(await col.products.find({}, { projection: { image: 0 } }).toArray());

// Dynamic pricing calculation helper
const applyPricingRules = async (prods) => {
  try {
    if (!col.pricing_rules) return prods;
    const rules = await col.pricing_rules.find({ active: true }).toArray();

    const now = new Date();
    const currentHour = now.getHours();
    const currentMin = now.getMinutes();
    const currentTimeString = `${String(currentHour).padStart(2,'0')}:${String(currentMin).padStart(2,'0')}`;

    return prods.map(p => {
      let finalPrice = p.price;
      let appliedRules = [];

      let isFlashSale = false;
      let expirySale = false;
      let flashSaleDiscount = 0;
      let flashSaleExpires = null;
      let flashSaleReason = '';

      // 1. A flash sale started on this item
      if (p.flashSale && p.flashSaleExpires) {
        const expires = new Date(p.flashSaleExpires);
        if (expires > now) {
          isFlashSale = true;
          flashSaleDiscount = parseFloat(p.flashSaleDiscount) || 0;
          flashSaleExpires = p.flashSaleExpires;
          flashSaleReason = 'Special Flash Sale!';
        }
      }

      // 2. The shop's expiry sale. Without one, goods near or past their date
      // keep their normal price.
      if (!isFlashSale) {
        const left = daysLeft(p.expiryDate, now);
        const sale = expirySaleFor(rules, left);
        if (sale) {
          isFlashSale = true;
          expirySale = true;
          flashSaleDiscount = parseFloat(sale.discountPercent) || 0;
          // shoppers aren't told an item is close to its date, only when it is past it
          flashSaleReason = left < 0 ? clearanceText(p.expiryDate) : '';
        }
      }

      if (isFlashSale && flashSaleDiscount > 0) {
        finalPrice = finalPrice * (1 - (flashSaleDiscount / 100));
        appliedRules.push(`Flash Sale (${flashSaleDiscount}% Off)`);
      } else if (rules.length) {
        for (const rule of rules) {
          if (rule.type === 'happy_hour') {
            if (rule.startHour && rule.endHour) {
              if (currentTimeString >= rule.startHour && currentTimeString <= rule.endHour) {
                finalPrice = finalPrice * (1 - (rule.discountPercent / 100));
                appliedRules.push(rule.name);
              }
            }
          }
        }
      }

      return {
        ...p,
        originalPrice: p.price,
        price: roundPrice(finalPrice, p.price),
        discountApplied: appliedRules.length > 0,
        appliedRules,
        isFlashSale,
        expirySale,
        flashSaleDiscount,
        flashSaleExpires,
        flashSaleReason
      };
    });
  } catch (err) {
    console.error('Error in applyPricingRules:', err);
    return prods;
  }
};

module.exports = { pricedCatalog, applyPricingRules, publicProduct };
