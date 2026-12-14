// Customer app "Me" area: profile hub, rewards, settings, edit profile and
// about. App.jsx owns all state; these screens receive it through `ctx` so the
// shop logic stays in one place and the screens stay presentational.
import React, { useEffect, useState } from 'react';
import { ScreenHeader, SettingsGroup, SettingsRow, Toggle, Segmented, PillButton, ConfirmSheet } from '../components/SettingsKit';
import { APP_VERSION } from '../version.generated';
import { t } from '../i18n';
import { waLink } from '../whatsapp';
import { deviceAlertsStatus, openDeviceSettings, phoneBrandGuide } from '../push';

const money = (n) => 'KES ' + Math.round(n || 0).toLocaleString('en-KE');
const TIER_ICON = { Bronze: '🥉', Silver: '🥈', Gold: '🥇', Platinum: '💎' };

// ---------- ME (profile hub) ----------
export function MeScreen({ ctx }) {
  const { customer, profile, Avatar, custAccount, custLoyalty, go, myOrders, favorites, cartCount, openWallet } = ctx;
  const tier = custAccount?.tier || custLoyalty?.tier || 'Bronze';
  const points = custLoyalty?.points ?? custAccount?.loyaltyPoints ?? 0;
  const activeOrders = (myOrders || []).filter(o => ['pending', 'packed', 'on_the_way'].includes(o.status)).length;
  const unusedVouchers = (custAccount?.vouchers || []).filter(v => !v.used).length;
  return (
    <>
      <ScreenHeader title={t('Me')} right={
        <button type="button" className="ui-header-back" aria-label={t('Settings')} onClick={() => go('settings')} style={{ fontSize: '1.15rem' }}>⚙️</button>
      } />
      <div className="ui-page">
        <button type="button" className="ui-hero" onClick={() => go('edit-profile')} style={{ width: '100%', textAlign: 'left', color: 'inherit', fontFamily: 'inherit', cursor: 'pointer' }}>
          <Avatar profile={profile} size={64} />
          <div className="ui-hero-text">
            <h2>{profile?.name || customer?.name || 'Shopper'}</h2>
            <p>📱 {customer?.customerId}</p>
            <span className="ui-chip">{TIER_ICON[tier] || '⭐'} {tier} member</span>
            {custAccount?.isOwner && <span className="ui-chip" style={{ marginLeft: 6 }}>👑 Owner</span>}
          </div>
          <span className="ui-row-chevron">›</span>
        </button>

        <div className="ui-wallet">
          <div className="ui-wallet-row">
            <div><small>{t('Wallet cash')}</small><b>{money(custAccount?.walletBalance)}</b></div>
            <div style={{ textAlign: 'right' }}><small>{t('Points')}</small><b>{points.toLocaleString('en-KE')}</b></div>
          </div>
          <div className="ui-wallet-actions">
            <button type="button" onClick={openWallet}>{t('🪙 Convert points')}</button>
            <button type="button" onClick={() => go('rewards')}>{t('🎁 Rewards store')}</button>
          </div>
        </div>

        <div className="ui-quick">
          <button type="button" onClick={() => go('orders')}><span>📦</span>Orders{activeOrders > 0 && <i className="ui-badge">{activeOrders}</i>}</button>
          <button type="button" onClick={() => go('favorites')}><span>❤️</span>Favorites{favorites?.length > 0 && <i className="ui-badge">{favorites.length}</i>}</button>
          <button type="button" onClick={() => go('rewards')}><span>🎟️</span>Vouchers{unusedVouchers > 0 && <i className="ui-badge">{unusedVouchers}</i>}</button>
          <button type="button" onClick={() => go('cart')}><span>🛒</span>Cart{cartCount > 0 && <i className="ui-badge">{cartCount}</i>}</button>
        </div>

        {custAccount?.outstandingDebt > 0 && (
          <SettingsGroup>
            <SettingsRow icon="⚠️" tone="red" label={`Outstanding balance ${money(custAccount.outstandingDebt)}`} sub="Tap to pay it off from your wallet or by M-Pesa." onClick={() => go('debt')} />
          </SettingsGroup>
        )}

        <SettingsGroup title={t('My shopping')}>
          <SettingsRow icon="📦" tone="orange" label={t('My orders')} sub={t('Track deliveries and past orders')} onClick={() => go('orders')} />
          <SettingsRow icon="🔁" tone="blue" label={t('Repeat orders')} sub={t('Milk & bread every morning — ordered for you')} onClick={() => go('repeat-orders')} />
          <SettingsRow icon="🧺" tone="green" label={t('Lipa mdogo mdogo')} sub={t('Pay bit by bit for goods set aside')} onClick={() => go('layaway')} />
          <SettingsRow icon="🎁" tone="gold" label={t('Rewards & vouchers')} sub={`${points.toLocaleString('en-KE')} points · ${unusedVouchers} voucher${unusedVouchers === 1 ? '' : 's'}`} onClick={() => go('rewards')} />
          <SettingsRow icon="👥" tone="green" label={t('Invite friends')} sub={t('You both earn bonus points')} onClick={() => go('referral')} />
          <SettingsRow icon="🏷️" tone="purple" label={t('Offers & promos')} onClick={() => go('offers')} />
        </SettingsGroup>

        <SettingsGroup title={t('Account')}>
          <SettingsRow icon="📊" label={t('Account summary')} value={custAccount ? `${custAccount.orderCount || 0} orders · ${money(custAccount.totalSpent)}` : ''} />
          {custAccount?.memberSince && <SettingsRow icon="📅" label={t('Member since')} value={new Date(custAccount.memberSince).toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi', month: 'short', year: 'numeric' })} />}
          <SettingsRow icon="⚙️" label={t('Settings')} sub={t('Notifications, delivery, updates, privacy')} onClick={() => go('settings')} />
        </SettingsGroup>

        <SettingsGroup title={t('Help')}>
          <SettingsRow icon="⭐" label={t('Rate us / send feedback')} onClick={() => go('review')} />
          <SettingsRow icon="📲" label={t('Share the app')} onClick={() => go('share')} />
          <SettingsRow icon="ℹ️" label={t('About BlitzMall')} onClick={() => go('about')} />
        </SettingsGroup>
      </div>
    </>
  );
}

// ---------- DEBT / CHEI (pay down what you owe the shop) ----------
export function DebtScreen({ ctx }) {
  const { custFetch, API_URL, custAccount, refreshAccount, goBack, showToast } = ctx;
  const [data, setData] = useState(null);
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState('');

  const load = React.useCallback(async () => {
    try {
      const r = await custFetch(`${API_URL}/customer/credit/history`);
      const d = await r.json().catch(() => ({}));
      if (r.ok) { setData(d); setAmount(d.outstanding ? String(d.outstanding) : ''); }
    } catch (e) {}
  }, [custFetch, API_URL]);
  React.useEffect(() => { load(); }, [load]);

  const outstanding = data?.outstanding ?? custAccount?.outstandingDebt ?? 0;
  const amt = Math.max(0, Math.min(parseFloat(amount) || 0, outstanding));
  const walletCash = custAccount?.walletBalance || 0;

  const done = async (msg) => { showToast(msg); setWaiting(''); setBusy(false); await load(); if (refreshAccount) refreshAccount(); };

  const payWallet = async () => {
    if (!(amt > 0)) return;
    setBusy(true);
    try {
      const r = await custFetch(`${API_URL}/customer/credit/pay-wallet`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ amount: amt })
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.success) await done(`✅ Paid ${money(d.paid)} from your wallet`);
      else { showToast(d.error || 'Payment failed'); setBusy(false); }
    } catch (e) { showToast('Payment failed'); setBusy(false); }
  };

  const payMpesa = async () => {
    if (!(amt > 0)) return;
    setBusy(true);
    try {
      const r = await custFetch(`${API_URL}/customer/credit/pay-mpesa`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ amount: amt })
      });
      const d = await r.json().catch(() => ({}));
      if (!(r.ok && d.success)) { showToast(d.error || 'Could not start the payment'); setBusy(false); return; }
      setWaiting(d.simulated ? '🧪 Test server — marking paid in a moment…' : '📱 Check your phone and enter your M-Pesa PIN…');
      const id = d.checkoutRequestId;
      const started = Date.now();
      const poll = async () => {
        if (Date.now() - started > 90000) { showToast('Still waiting for M-Pesa — check back shortly'); setWaiting(''); setBusy(false); await load(); return; }
        try {
          const s = await custFetch(`${API_URL}/mpesa/status/${id}`);
          const sd = await s.json().catch(() => ({}));
          if (sd.status === 'confirmed') return done('✅ Payment received — balance updated');
          if (sd.status === 'failed') { showToast('❌ Payment failed or cancelled'); setWaiting(''); setBusy(false); return; }
        } catch (e) {}
        setTimeout(poll, 2500);
      };
      setTimeout(poll, 2500);
    } catch (e) { showToast('Could not start the payment'); setBusy(false); }
  };

  return (
    <>
      <ScreenHeader title="My balance" onBack={goBack} />
      <div className="ui-page">
        <div className="ui-wallet" style={{ background: outstanding > 0 ? 'linear-gradient(135deg, #ff2d2d, #ff7a1a)' : undefined }}>
          <div className="ui-wallet-row">
            <div><small>You owe the shop</small><b>{money(outstanding)}</b></div>
            <div style={{ textAlign: 'right' }}><small>Wallet cash</small><b>{money(walletCash)}</b></div>
          </div>
        </div>

        {outstanding > 0 ? (
          <SettingsGroup title="Pay it off">
            <div className="ui-row" style={{ display: 'block', padding: '12px 16px' }}>
              <label style={{ fontSize: '.8rem', color: 'var(--muted)' }}>Amount to pay</label>
              <input type="number" min="1" max={outstanding} inputMode="decimal" value={amount}
                onChange={e => setAmount(e.target.value)}
                style={{ width: '100%', marginTop: 6, padding: '10px 12px', borderRadius: 10, border: '1px solid var(--line)', background: 'var(--bg-2)', color: 'var(--text)', fontSize: '1rem' }} />
            </div>
            {waiting ? (
              <div className="ui-row" style={{ padding: '12px 16px', color: 'var(--orange)' }}>{waiting}</div>
            ) : (
              <div style={{ display: 'flex', gap: 10, padding: '4px 16px 14px' }}>
                <PillButton onClick={payWallet} disabled={busy || !(amt > 0) || walletCash < amt}>🪙 Pay from wallet</PillButton>
                <PillButton onClick={payMpesa} disabled={busy || !(amt > 0)}>📱 Pay by M-Pesa</PillButton>
              </div>
            )}
            {walletCash < amt && <div className="ui-row" style={{ padding: '0 16px 12px', fontSize: '.78rem', color: 'var(--muted)' }}>Not enough wallet cash for this amount — top up your wallet or pay by M-Pesa.</div>}
          </SettingsGroup>
        ) : (
          <SettingsGroup><SettingsRow icon="✅" tone="green" label="You're all cleared" sub="Nothing outstanding — thank you!" /></SettingsGroup>
        )}

        <SettingsGroup title="History">
          {(data?.entries || []).length === 0 && <SettingsRow icon="🧾" label="No debts on record" />}
          {(data?.entries || []).map(e => (
            <SettingsRow key={e.id} icon={e.paid ? '✅' : '🧾'}
              label={`${money(e.amount)}${e.note ? ' · ' + e.note : ''}`}
              sub={`${e.createdAt ? new Date(e.createdAt).toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short', year: 'numeric' }) : ''}${e.paid ? ' · settled' : ` · ${money(e.outstanding)} left`}`}
              value={e.paid ? '' : money(e.outstanding)} />
          ))}
        </SettingsGroup>
      </div>
    </>
  );
}

// ---------- REWARDS ----------
export function RewardsScreen({ ctx }) {
  const { custAccount, custLoyalty, loyaltyRewards, redeemReward, openWallet, goBack, showToast } = ctx;
  const points = custLoyalty?.points ?? custAccount?.loyaltyPoints ?? 0;
  const vouchers = custAccount?.vouchers || [];
  const unused = vouchers.filter(v => !v.used);
  const copy = (code) => { try { navigator.clipboard && navigator.clipboard.writeText(code); } catch (e) {} showToast(`Copied ${code} — paste it at checkout`); };
  const describe = (v) => v.type === 'percent' ? `${v.value}% off` : v.type === 'free_delivery' ? 'Free delivery' : `KES ${v.value} off`;
  return (
    <>
      <ScreenHeader title={t('Rewards')} onBack={goBack} />
      <div className="ui-page">
        <div className="ui-wallet">
          <div className="ui-wallet-row">
            <div><small>{custLoyalty?.tier || custAccount?.tier || 'Bronze'} tier</small><b>{points.toLocaleString('en-KE')} pts</b></div>
            <div style={{ textAlign: 'right' }}><small>{t('Wallet cash')}</small><b>{money(custAccount?.walletBalance)}</b></div>
          </div>
          <div className="ui-wallet-actions">
            <button type="button" onClick={openWallet}>{t('🪙 Convert points to cash')}</button>
          </div>
        </div>

        <SettingsGroup title={t('Redeem points')} footer="Earn 1 point for every KES 200 you spend. Coupons are tied to your number and work once.">
          {(loyaltyRewards || []).length === 0 && <div className="ui-empty"><span>🎁</span>{t('The rewards store is loading…')}</div>}
          {(loyaltyRewards || []).map(r => (
            <SettingsRow key={r._id} icon="🎟️" tone="gold" label={r.name} sub={`${r.pointsCost} points`}
              right={<PillButton disabled={points < r.pointsCost} onClick={() => redeemReward(r._id)}>{t('Redeem')}</PillButton>} />
          ))}
        </SettingsGroup>

        <SettingsGroup title={`My vouchers (${unused.length})`}>
          {unused.length === 0 && <div className="ui-empty"><span>🎟️</span>{t('No unused vouchers. Spin the wheel or redeem points to win some.')}</div>}
          {unused.map(v => (
            <SettingsRow key={v.code} icon="🏷️" tone="orange" label={v.code}
              sub={`${describe(v)}${v.minPurchase ? ` · min ${money(v.minPurchase)}` : ''}${v.expiresAt ? ` · expires ${new Date(v.expiresAt).toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi' })}` : ''}`}
              right={<PillButton kind="ghost" onClick={() => copy(v.code)}>{t('Copy')}</PillButton>} />
          ))}
        </SettingsGroup>
      </div>
    </>
  );
}

// ---------- EDIT PROFILE ----------
export function EditProfileScreen({ ctx }) {
  const { profile, customer, saveProfile, onUpload, AVATARS, getAvatarSrc, Avatar, goBack, showToast } = ctx;
  const [name, setName] = useState(profile?.name || customer?.name || '');
  const save = () => {
    const clean = name.trim().slice(0, 40);
    if (!clean) { showToast('Please enter your name'); return; }
    saveProfile({ ...(profile || {}), name: clean });
    showToast('✅ Profile saved');
    goBack();
  };
  return (
    <>
      <ScreenHeader title={t('Edit profile')} onBack={goBack} right={<PillButton onClick={save}>{t('Save')}</PillButton>} />
      <div className="ui-page">
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: 18 }}><Avatar profile={profile} size={96} /></div>
        <SettingsGroup title={t('Photo')}>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', padding: 14, alignItems: 'center' }}>
            {AVATARS.map(a => (
              <button key={a.id} type="button" className={`avatar-pick ${profile?.avatarId === a.id && !profile?.photo ? 'sel' : ''}`}
                onClick={() => saveProfile({ ...(profile || {}), avatarId: a.id, photo: null })}>
                <img src={getAvatarSrc(a.src)} alt={a.id} />
              </button>
            ))}
            <label className="avatar-upload" title={t('Upload a photo')}>＋<input type="file" accept="image/*" onChange={onUpload} hidden /></label>
          </div>
        </SettingsGroup>
        <SettingsGroup title="Details" footer="Your phone number is your account — points, wallet, vouchers and orders live under it. To use a different number, sign out and sign in with the new one.">
          <div className="ui-field">
            <label htmlFor="ui-name">{t('Display name')}</label>
            <input id="ui-name" value={name} maxLength={40} onChange={e => setName(e.target.value)} placeholder={t('Your name')} />
          </div>
          <SettingsRow icon="📱" label={t('Phone number')} value={customer?.customerId} />
        </SettingsGroup>
      </div>
    </>
  );
}

// ---------- SETTINGS ----------
export function SettingsScreen({ ctx }) {
  const {
    customer, goBack, go, showToast,
    notifEnabled, enablePush, disablePush, sendTestPush, testPushBusy,
    pushStatus, retryPush, pushOffers, setPushOffers,
    perfMode, setPerfMode, defaultArea, setDefaultArea, lang, switchLanguage,
    pendingOfflineOrders, syncOfflineOrders, clearCachedData,
    update, bundleVersion, isNativeApp, isDesktopApp,
    shopInfo, signOut, signOutEverywhere, exitApp, appLock
  } = ctx;
  const [confirm, setConfirm] = useState(null); // 'signout' | 'everywhere' | 'clear' | 'exit'
  // What the phone itself reports (APK 13+): notifications allowed, battery
  // limits, maker — refreshed when the shopper comes back from phone settings.
  const [device, setDevice] = useState({ available: false });
  const [guideOpen, setGuideOpen] = useState(false);
  useEffect(() => {
    if (!isNativeApp) return;
    let alive = true;
    const load = () => deviceAlertsStatus().then(s => { if (alive) setDevice(s); }).catch(() => {});
    load();
    const onVis = () => { try { if (!document.hidden) load(); } catch (e) {} };
    try { document.addEventListener('visibilitychange', onVis); } catch (e) {}
    return () => {
      alive = false;
      try { document.removeEventListener('visibilitychange', onVis); } catch (e) {}
    };
  }, [isNativeApp]);
  const guide = phoneBrandGuide(device.manufacturer);
  const openSettings = async (which) => {
    const opened = await openDeviceSettings(which);
    if (!opened) showToast(t("Couldn't open it — please open your phone's Settings app"));
  };
  const pushSub = {
    on: t('On'),
    blocked: isNativeApp
      ? t('Blocked — allow notifications for BlitzMall in phone settings')
      : t('Blocked — allow notifications for this site in your browser settings'),
    not_registered: t('Not registered — tap to retry'),
    in_app: t('On while BlitzMall is open'),
    off: t('Off')
  }[pushStatus] || (notifEnabled ? t('On') : t('Off'));
  const phoneDigits = (shopInfo?.phone || '').replace(/[^0-9]/g, '');
  const intl = phoneDigits.startsWith('0') ? '254' + phoneDigits.slice(1) : phoneDigits;
  const mapsUrl = shopInfo?.coords ? `https://www.google.com/maps/dir/?api=1&destination=${shopInfo.coords.lat},${shopInfo.coords.lng}` : null;
  const open = (url) => { try { window.open(url, '_blank', 'noopener'); } catch (e) {} };
  const versionLabel = `v${APP_VERSION}${update.pcAppVersion ? ` (desktop ${update.pcAppVersion})` : ''}`;

  return (
    <>
      <ScreenHeader title={t('Settings')} onBack={goBack} />
      <div className="ui-page">
        <SettingsGroup title={t('Account')}>
          <SettingsRow icon="👤" tone="orange" label={t('Edit profile')} sub={t('Name and photo')} onClick={() => go('edit-profile')} />
          <SettingsRow icon="📱" label={t('Signed in as')} value={customer?.customerId} />
        </SettingsGroup>

        {appLock && (
          <SettingsGroup title={t('Security')} footer={appLock.hasFingerprint ? t('The app locks every time you leave it. Unlock with your fingerprint, or your PIN as a backup.') : t('The app locks with your PIN every time you leave it.')}>
            <SettingsRow icon="🔒" tone="blue" label={t('App lock')} value={appLock.hasFingerprint ? t('Fingerprint + PIN') : 'PIN'} />
            <SettingsRow icon="🔢" label={t('Change PIN')} onClick={appLock.changePin} />
          </SettingsGroup>
        )}

        <SettingsGroup title={t('Notifications')} footer={t('Order updates, payment confirmations, prizes and new offers.')}>
          <SettingsRow icon="🔔" tone="gold" label={t('Push notifications')} sub={pushSub}
            right={<>
              {pushStatus === 'not_registered' && <PillButton kind="ghost" onClick={retryPush}>{t('Retry')}</PillButton>}
              {pushStatus === 'blocked' && device.available && <PillButton kind="ghost" onClick={() => openSettings('notifications')}>{t('Open settings')}</PillButton>}
              <Toggle checked={notifEnabled} label={t('Push notifications')} onChange={(v) => (v ? enablePush() : disablePush())} />
            </>} />
          <SettingsRow icon="🏷️" tone="orange" label={t('Deals & offers')} sub={t('Flash sales, coupons and happy hours')} disabled={!notifEnabled}
            right={<Toggle checked={!!pushOffers && notifEnabled} disabled={!notifEnabled} label={t('Deals & offers')} onChange={setPushOffers} />} />
          <SettingsRow icon="🧪" label={t('Send a test notification')} sub={t('Check that alerts reach this device')}
            right={<PillButton kind="ghost" disabled={!notifEnabled || testPushBusy} onClick={sendTestPush}>{testPushBusy ? 'Sending…' : 'Test'}</PillButton>} />
          {isNativeApp && (
            <SettingsRow icon="🔋" tone="green" label={t('Get alerts when the app is closed')}
              sub={device.available && device.ignoringBatteryOptimizations ? t('Battery has no limits for BlitzMall ✅') : t('Some phones block alerts when you close the app')}
              onClick={() => setGuideOpen(o => !o)} />
          )}
          {isNativeApp && guideOpen && (
            <div className="ui-prose">
              <p><b>{guide.brand}</b></p>
              <ol style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                {guide.steps.map((step, i) => <li key={i} style={{ marginTop: 4 }}>{t(step)}</li>)}
              </ol>
              {device.available && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
                  <PillButton kind="ghost" onClick={() => openSettings('battery')}>{t('Battery: allow background')}</PillButton>
                  <PillButton kind="ghost" onClick={() => openSettings('autostart')}>{t('Auto-start')}</PillButton>
                </div>
              )}
            </div>
          )}
        </SettingsGroup>

        <SettingsGroup title={t('Shopping')} footer="Pre-selected at checkout. Mall Area delivery is free; standard delivery starts at KES 150 and baskets over KES 1,500 ride free.">
          <SettingsRow icon="🚚" tone="green" label={t('Default delivery')}
            right={<Segmented value={defaultArea} onChange={setDefaultArea} options={[{ value: 'mall', label: 'Mall Area' }, { value: 'standard', label: 'Standard' }]} />} />
        </SettingsGroup>

        <SettingsGroup title={t('Display')}>
          <SettingsRow icon="🌐" tone="blue" label={t('Language')} sub={lang === 'sw' ? 'Language' : 'Lugha'}
            right={<Segmented value={lang} onChange={switchLanguage} options={[{ value: 'en', label: 'English' }, { value: 'sw', label: 'Kiswahili' }]} />} />
          <SettingsRow icon="⚡" tone="purple" label={t('Performance mode')} sub={t('Fewer animations and blur effects — smoother on older phones')}
            right={<Toggle checked={perfMode} label={t('Performance mode')} onChange={setPerfMode} />} />
        </SettingsGroup>

        <SettingsGroup title={t('Storage & data')}>
          <SettingsRow icon="📤" label={t('Orders waiting to send')} sub={t('Orders placed while offline are sent automatically when you reconnect')}
            value={String(pendingOfflineOrders)}
            right={pendingOfflineOrders > 0 ? <PillButton kind="ghost" onClick={syncOfflineOrders}>{t('Send now')}</PillButton> : null} />
          <SettingsRow icon="🧹" label={t('Clear cached data')} sub={t('Re-downloads products and order history. Your account is untouched.')} onClick={() => setConfirm('clear')} />
        </SettingsGroup>

        <SettingsGroup title={t('App')} footer={update.status || null}>
          <SettingsRow icon="🔄" tone="blue" label={t('Check for updates')} sub={isNativeApp ? 'Updates download in the background and apply next time you open the app' : isDesktopApp ? 'The desktop app updates itself and restarts' : 'The web app is always up to date'}
            right={<PillButton onClick={update.check} disabled={update.checking}>{update.checking ? 'Checking…' : 'Check'}</PillButton>} />
          {update.pcLatest && (
            <SettingsRow icon="⬇️" tone="orange" label={`Download v${update.pcLatest.version}`} sub={t('Opens the installer download')} onClick={update.openDownload} />
          )}
          {update.ready && (
            <SettingsRow icon="🚀" tone="green" label={t('Restart to update')} sub={update.restartIn > 0 ? `Restarting automatically in ${update.restartIn}s` : 'The new version is downloaded'}
              right={<PillButton kind="success" onClick={update.apply}>{t('Restart')}</PillButton>} />
          )}
          <SettingsRow icon="🏷️" label={t('Version')} value={versionLabel} />
          {bundleVersion && <SettingsRow icon="📦" label={t('Content bundle')} value={bundleVersion} />}
        </SettingsGroup>

        <SettingsGroup title={t('Help & support')}>
          {phoneDigits && <SettingsRow icon="📞" tone="green" label={t('Call the shop')} value={shopInfo.phone} onClick={() => open(`tel:${phoneDigits}`)} />}
          {phoneDigits && <SettingsRow icon="💬" tone="green" label={t('Chat on WhatsApp')} onClick={() => open(waLink(intl))} />}
          {mapsUrl && <SettingsRow icon="📍" tone="red" label={t('Directions to Blitz Mall')} sub={shopInfo?.location || 'Matunda, Kakamega'} onClick={() => open(mapsUrl)} />}
          <SettingsRow icon="⭐" tone="gold" label={t('Rate us / send feedback')} onClick={() => go('review')} />
          <SettingsRow icon="📲" label={t('Share the app')} onClick={() => go('share')} />
        </SettingsGroup>

        <SettingsGroup title={t('About')}>
          <SettingsRow icon="ℹ️" label={t('About BlitzMall')} onClick={() => go('about')} />
          <SettingsRow icon="🔒" label={t('Privacy & terms')} onClick={() => go('about')} />
        </SettingsGroup>

        <SettingsGroup title={t('Sign out')} footer="Signing out everywhere ends the session on every phone, PC and browser using this number.">
          <SettingsRow icon="↩️" label={t('Sign out')} danger onClick={() => setConfirm('signout')} />
          <SettingsRow icon="🛡️" label={t('Sign out of all devices')} danger onClick={() => setConfirm('everywhere')} />
          {isNativeApp && <SettingsRow icon="🚪" label={t('Close the app')} danger onClick={() => setConfirm('exit')} />}
        </SettingsGroup>
      </div>

      <ConfirmSheet open={confirm === 'signout'} title={t('Sign out?')} message="Your points, wallet and orders stay on your number — sign back in any time with your PIN." confirmLabel="Sign out" danger
        onCancel={() => setConfirm(null)} onConfirm={() => { setConfirm(null); signOut(); }} />
      <ConfirmSheet open={confirm === 'everywhere'} title={t('Sign out of all devices?')} message="Every phone, PC and browser signed in with this number will need your PIN again." confirmLabel="Sign out everywhere" danger
        onCancel={() => setConfirm(null)} onConfirm={() => { setConfirm(null); signOutEverywhere(); }} />
      <ConfirmSheet open={confirm === 'clear'} title={t('Clear cached data?')} message="Products and order history are downloaded again. Your cart and account are kept." confirmLabel="Clear"
        onCancel={() => setConfirm(null)} onConfirm={() => { setConfirm(null); clearCachedData(); }} />
      <ConfirmSheet open={confirm === 'exit'} title={t('Close BlitzMall?')} confirmLabel="Close" danger
        onCancel={() => setConfirm(null)} onConfirm={() => { setConfirm(null); exitApp(); }} />
    </>
  );
}

// ---------- ABOUT ----------
// Kenya Data Protection Act: download what the shop holds, or delete the account.
function DataRightsGroup({ ctx }) {
  const { custFetch, API_URL, showToast, signOut, customer } = ctx;
  const [busy, setBusy] = useState('');
  const [del, setDel] = useState(null); // null | { blockers: [] }
  const [pin, setPin] = useState('');
  const [err, setErr] = useState('');
  if (!customer || !custFetch) return null;

  const download = async () => {
    setBusy('export');
    try {
      const r = await custFetch(`${API_URL}/customer/my-data`);
      const d = await r.json().catch(() => null);
      if (!r.ok || !d) { showToast((d && d.error) || 'Could not prepare your data'); return; }
      const blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `blitzmall-my-data-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast('📄 Your data was downloaded');
    } catch (e) { showToast('Could not download — check your connection'); }
    finally { setBusy(''); }
  };

  const startDelete = async () => {
    setBusy('check'); setErr(''); setPin('');
    try {
      const r = await custFetch(`${API_URL}/customer/delete-account`);
      const d = await r.json().catch(() => ({}));
      setDel({ blockers: Array.isArray(d.blockers) ? d.blockers : [] });
    } catch (e) { showToast('Could not check your account — try again'); }
    finally { setBusy(''); }
  };

  const confirmDelete = async () => {
    if (!/^\d{4,6}$/.test(pin)) { setErr('Enter your 4–6 digit PIN'); return; }
    setBusy('delete'); setErr('');
    try {
      const r = await custFetch(`${API_URL}/customer/delete-account`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.success) { setErr(d.error || 'Could not delete the account'); if (Array.isArray(d.blockers)) setDel({ blockers: d.blockers }); return; }
      setDel(null);
      showToast('Your account was deleted. Goodbye 👋');
      signOut && signOut();
    } catch (e) { setErr('Could not reach the shop — try again'); }
    finally { setBusy(''); }
  };

  return (
    <>
      <SettingsGroup title={t('Your data')} footer="Kenya's Data Protection Act gives you the right to see and delete your personal data.">
        <SettingsRow icon="📄" label={t('Download my data')} sub={t('Everything the shop holds about you, as a file')} onClick={busy ? undefined : download} right={busy === 'export' ? <span className="ui-muted">…</span> : null} />
        <SettingsRow icon="🗑️" label={t('Delete my account')} danger onClick={busy ? undefined : startDelete} right={busy === 'check' ? <span className="ui-muted">…</span> : null} />
      </SettingsGroup>
      {del && (
        <div className="ui-sheet-backdrop" onClick={() => setDel(null)}>
          <div className="ui-sheet" role="dialog" aria-modal="true" onClick={e => e.stopPropagation()}>
            <h3>{t('Delete my account?')}</h3>
            {del.blockers.length > 0 ? (
              <>
                <p>Please sort these out first:</p>
                <ul style={{ margin: '6px 0 0 18px', lineHeight: 1.5 }}>{del.blockers.map((b, i) => <li key={i}>{b}</li>)}</ul>
                <div className="ui-sheet-actions"><button type="button" className="ui-pill primary" onClick={() => setDel(null)}>OK</button></div>
              </>
            ) : (
              <>
                <p>Your name, number, points, vouchers, saved baskets and chats are deleted for good. Receipts the shop must keep for tax stay, without your name or number. This can't be undone.</p>
                <input type="password" inputMode="numeric" autoComplete="current-password" maxLength={6} placeholder="Your PIN" value={pin}
                  onChange={e => setPin(e.target.value.replace(/\D/g, ''))} style={{ width: '100%', marginTop: 10, padding: '10px 12px', borderRadius: 10, fontSize: '1rem' }} />
                {err && <p style={{ color: '#ff6b6b', marginTop: 6 }}>{err}</p>}
                <div className="ui-sheet-actions">
                  <button type="button" className="ui-pill ghost" onClick={() => setDel(null)}>Cancel</button>
                  <button type="button" className="ui-pill danger" disabled={busy === 'delete'} onClick={confirmDelete}>{busy === 'delete' ? 'Deleting…' : 'Delete for good'}</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}

export function AboutScreen({ ctx }) {
  const { goBack, BlitzLogo, update } = ctx;
  return (
    <>
      <ScreenHeader title={t('About')} onBack={goBack} />
      <div className="ui-page">
        <div className="ui-about-hero">
          <BlitzLogo size={72} />
          <h1>BLITZ<b>MALL</b></h1>
          <p>Version {APP_VERSION}{update?.pcAppVersion ? ` · desktop ${update.pcAppVersion}` : ''}</p>
          <p>Matunda, Kakamega</p>
        </div>
        <SettingsGroup title={t('Privacy')}>
          <div className="ui-prose">
            <p><b>What we keep.</b> Your name, phone number, delivery addresses and map pin you choose to share, your orders, loyalty points, wallet, vouchers, shop credit, and your chats with the shop assistant.</p>
            <p style={{ marginTop: 8 }}><b>Why.</b> To deliver your orders, run the loyalty programme, keep the accounts the law requires (KRA) and send the notifications and WhatsApp messages you switch on. We never sell your data.</p>
            <p style={{ marginTop: 8 }}><b>How long.</b> Assistant chats and message copies are deleted after a year, in-app notifications after six months. Sales records are kept as tax law requires.</p>
            <p style={{ marginTop: 8 }}><b>Your account is your number.</b> Signing in needs your phone number and your PIN, which is stored scrambled so even the shop can't read it. You can sign out of every device from Settings.</p>
            <p style={{ marginTop: 8 }}><b>Payments.</b> M-Pesa payments are confirmed directly with Safaricom; we never see your M-Pesa PIN.</p>
            <p style={{ marginTop: 8 }}><b>Your rights.</b> Under Kenya's Data Protection Act you can see, correct or delete your data — use the buttons below, edit your profile, or ask the shop.</p>
          </div>
        </SettingsGroup>
        <SettingsGroup title={t('Terms')}>
          <div className="ui-prose">
            <p>Prices and stock are confirmed when you check out. Delivery outside the Mall Area is confirmed by the shop before dispatch. Vouchers and wallet cash are tied to your number, can only be spent at Blitz Mall, are not transferable and can't be paid out as cash; a wallet holds at most KES 20,000. Points are earned on delivered orders (1 point per KES 200) and are removed if an order is cancelled or refunded.</p>
          </div>
        </SettingsGroup>
        <DataRightsGroup ctx={ctx} />
        <p className="ui-group-footer" style={{ textAlign: 'center', marginTop: 18 }}>© {new Date().getFullYear()} Blitz Mall. Made in Kenya 🇰🇪</p>
      </div>
    </>
  );
}
