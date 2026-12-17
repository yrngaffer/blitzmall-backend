// Blitz Mall HQ → Settings. One place for everything about THIS device and
// THIS staff account (the other tabs are about the shop): account & security,
// notifications, display, server connection, updates and about.
import React, { useEffect, useRef, useState } from 'react';
import { SettingsGroup, SettingsRow, Toggle, PillButton, ConfirmSheet } from '../components/SettingsKit';
import { APP_VERSION } from '../version.generated';
import { enterTo } from '../enterKey';
import { deviceAlertsStatus, openDeviceSettings, phoneBrandGuide, pushPermission } from '../push';

const LIVE_API = 'https://blitzmall-backend.onrender.com/api';
const isNative = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
const desktop = () => (typeof window !== 'undefined' ? window.blitzDesktop : null);
const updater = () => (typeof window !== 'undefined' ? window.blitzUpdater : null);
const ROLE_LABEL = { owner: '👑 Owner', manager: '🧭 Manager', cashier: '🧾 Cashier', staff: '🧰 Staff' };

export default function AdminSettings({ ctx }) {
  const {
    API_URL, user, branchName, authGet, authPost, askReauth, logout, onTokenRefreshed, onUserChanged, onExit,
    muted, setMuted, showBanner, setShowBanner, perfMode, setPerfMode,
    pushStatus, sendStaffTestPush, pcPopups, openPcPopupSettings, staffPushRegistered, staffPushReason, retryStaffPush, unregisterStaffPush, appLock
  } = ctx;

  // ----- account & security -----
  const [pwOpen, setPwOpen] = useState(false);
  const [pw, setPw] = useState({ current: '', next: '', confirm: '', code: '' });
  const [pwMsg, setPwMsg] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [confirm, setConfirm] = useState(null);

  // ----- two-step sign-in (TOTP) -----
  const [mfa, setMfa] = useState(null);           // status from the server
  const [mfaSetup, setMfaSetup] = useState(null); // { qr, manualKey } while enrolling
  const [mfaCode, setMfaCode] = useState('');
  const [mfaMsg, setMfaMsg] = useState('');
  const [mfaBusy, setMfaBusy] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState(null); // shown once
  const loadMfa = async () => {
    try { const r = await authGet(API_URL + '/admin/me/mfa'); const d = await r.json(); if (r.ok) setMfa(d); } catch (e) {}
  };
  useEffect(() => { loadMfa(); }, [API_URL]); // eslint-disable-line react-hooks/exhaustive-deps

  const startMfaSetup = async () => {
    setMfaMsg('');
    const out = await askReauth({
      title: mfa && mfa.enabled ? 'Move two-step sign-in to a new phone?' : 'Set up two-step sign-in?',
      message: mfa && mfa.enabled ? 'Your current authenticator keeps working until the new one is confirmed.' : '',
      confirmLabel: 'Continue', needCode: !!(mfa && mfa.enabled),
      run: (creds) => authPost(API_URL + '/admin/me/mfa/setup', creds)
    });
    if (!out) return;
    if (out.data.success) { setMfaSetup({ qr: out.data.qr, manualKey: out.data.manualKey }); setMfaCode(''); }
    else setMfaMsg('❌ ' + (out.data.error || 'Could not start setup.'));
  };
  const activateMfa = async () => {
    setMfaBusy(true); setMfaMsg('');
    try {
      const r = await authPost(API_URL + '/admin/me/mfa/activate', { code: mfaCode.trim() });
      const d = await r.json().catch(() => ({}));
      if (d.success) {
        if (d.token) onTokenRefreshed(d.token);
        if (onUserChanged) onUserChanged({ mfaEnabled: true });
        setMfaSetup(null); setMfaCode('');
        setRecoveryCodes(d.recoveryCodes || []);
        setMfaMsg('✅ Two-step sign-in is on. Other devices were signed out.');
        loadMfa();
      } else {
        if (d.restart) setMfaSetup(null);
        setMfaMsg('❌ ' + (d.error || 'That code did not work.'));
      }
    } catch (e) { setMfaMsg('❌ Network error — try again.'); }
    setMfaBusy(false);
  };
  const newRecoveryCodes = async () => {
    setMfaMsg('');
    const out = await askReauth({
      title: 'Make new recovery codes?', message: 'Your old recovery codes stop working.', confirmLabel: 'Make new codes', needCode: true,
      run: (creds) => authPost(API_URL + '/admin/me/mfa/recovery-codes', creds)
    });
    if (!out) return;
    if (out.data.success) { setRecoveryCodes(out.data.recoveryCodes || []); loadMfa(); }
    else setMfaMsg('❌ ' + (out.data.error || 'Failed'));
  };
  const disableMfa = async () => {
    setMfaMsg('');
    const out = await askReauth({
      title: 'Turn off two-step sign-in?', message: 'You will sign in with just your password.', confirmLabel: 'Turn off', needCode: true,
      run: (creds) => authPost(API_URL + '/admin/me/mfa/disable', creds)
    });
    if (!out) return;
    if (out.data.success) { if (onUserChanged) onUserChanged({ mfaEnabled: false }); setMfaMsg('Two-step sign-in is off.'); loadMfa(); }
    else setMfaMsg('❌ ' + (out.data.error || 'Failed'));
  };
  const copyRecoveryCodes = async () => {
    try { await navigator.clipboard.writeText((recoveryCodes || []).join('\n')); setMfaMsg('📋 Recovery codes copied.'); }
    catch (e) { setMfaMsg('Copy failed — write the codes down instead.'); }
  };

  // ----- wallet ledger check (owner) -----
  const [walletAudit, setWalletAudit] = useState(null);
  const [walletBusy, setWalletBusy] = useState(false);
  const runWalletAudit = async () => {
    setWalletBusy(true);
    try {
      const r = await authGet(API_URL + '/admin/wallet/reconcile');
      const d = await r.json();
      setWalletAudit(r.ok ? d : { error: d.error || 'Check failed' });
    } catch (e) { setWalletAudit({ error: 'Could not reach the server' }); }
    setWalletBusy(false);
  };

  // The server also says so (mfaRequired), in case the status didn't load.
  const [pwAskCode, setPwAskCode] = useState(false);
  const pwNeedsCode = pwAskCode || !!(mfa && mfa.enabled);
  const pwReady = pw.current && pw.next && (!pwNeedsCode || pw.code.trim());
  const changePassword = async () => {
    setPwMsg('');
    if (pw.next.length < 8) { setPwMsg('New password must be at least 8 characters.'); return; }
    if (pw.next !== pw.confirm) { setPwMsg('The new passwords do not match.'); return; }
    setPwBusy(true);
    try {
      const r = await authPost(API_URL + '/admin/me/password', { currentPassword: pw.current, newPassword: pw.next, ...(pwNeedsCode ? { mfaCode: pw.code.trim() } : {}) });
      const d = await r.json().catch(() => ({}));
      if (d.success && d.token) {
        onTokenRefreshed(d.token);
        setPw({ current: '', next: '', confirm: '', code: '' });
        setPwOpen(false);
        setPwMsg('✅ ' + (d.message || 'Password changed.'));
      } else {
        if (d.mfaRequired) setPwAskCode(true);
        setPw(p => ({ ...p, code: '' })); // each code works once
        setPwMsg('❌ ' + (d.error || 'Could not change the password.'));
      }
    } catch (e) { setPwMsg('❌ Network error — try again.'); }
    setPwBusy(false);
  };

  const signOutEverywhere = async () => {
    // Drop this device's staff alerts while the session still works —
    // logout-all ends it, and the unregister in logout() would then be refused.
    try { if (unregisterStaffPush) await unregisterStaffPush(); } catch (e) {}
    try { await authPost(API_URL + '/admin/me/logout-all', {}); } catch (e) {}
    logout();
  };

  // ----- desktop notifications (PC / browser) -----
  const [osPermission, setOsPermission] = useState(() => (typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'));
  const askOsPermission = async () => {
    try {
      const p = await Notification.requestPermission();
      setOsPermission(p);
      if (p === 'granted' && retryStaffPush && !desktop()) retryStaffPush(); // push can register now too
    } catch (e) {}
  };

  // ----- push on this device (staff alerts) -----
  const onPc = !!desktop();
  const [phoneAlerts, setPhoneAlerts] = useState(null); // deviceAlertsStatus() — Android app 13+
  const [srvPush, setSrvPush] = useState(null);         // /notifications/status
  const [guideOpen, setGuideOpen] = useState(false);
  const [pushMsg, setPushMsg] = useState('');
  const [testBusy, setTestBusy] = useState(false);
  // Latest reason/retry for the listener below, which is set up once.
  const pushRef = useRef({});
  pushRef.current = { staffPushReason, retryStaffPush };
  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      if (isNative()) {
        const st = await deviceAlertsStatus();
        if (alive) setPhoneAlerts(st);
      }
      // Back from the phone/browser settings with notifications now allowed: register.
      const { staffPushReason: reason, retryStaffPush: retry } = pushRef.current;
      if ((reason === 'denied' || reason === 'not_asked') && retry && !desktop() && (await pushPermission()) === 'granted' && alive) retry();
    };
    refresh();
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { alive = false; document.removeEventListener('visibilitychange', onVisible); };
  }, []);

  const runPushTest = async () => {
    if (testBusy || !sendStaffTestPush) return;
    setTestBusy(true); setPushMsg('');
    try { const m = await sendStaffTestPush(); if (m) setPushMsg(m); } catch (e) {}
    setTestBusy(false);
  };
  const turnOnPush = async () => {
    setPushMsg('');
    // Browsers only show the permission prompt from a tap, so ask right here.
    if (!isNative() && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      try { setOsPermission(await Notification.requestPermission()); } catch (e) {}
    }
    if (retryStaffPush) retryStaffPush();
  };
  const openPhoneSettings = async (which) => {
    setPushMsg('');
    const opened = await openDeviceSettings(which);
    if (!opened) setPushMsg("Open your phone's Settings → Apps → BlitzMall to change this.");
  };

  // On the PC, Windows decides; the page itself is always told "granted".
  const pcBlocked = onPc && (pcPopups === 'off' || pcPopups === 'app-off');
  let popupSub = 'Not enabled yet';
  if (pcBlocked) popupSub = pcPopups === 'off' ? "Off in Windows for every app, so alerts can't pop up" : "Off in Windows for BlitzMall, so alerts can't pop up";
  else if (osPermission === 'granted') popupSub = 'Allowed on this computer';
  else if (osPermission === 'denied') popupSub = 'Blocked — allow notifications in Windows/browser settings';
  let popupFix = null;
  if (pcBlocked) popupFix = <PillButton onClick={openPcPopupSettings}>Turn on</PillButton>;
  else if (osPermission === 'default') popupFix = <PillButton onClick={askOsPermission}>Allow</PillButton>;

  const pushBlocked = !onPc && (staffPushReason === 'denied' || !!(phoneAlerts && phoneAlerts.available && phoneAlerts.notificationsEnabled === false));
  const fcmInfo = srvPush || pushStatus;
  let pushSub;
  if (pcBlocked) pushSub = 'Not showing. Windows is blocking pop-ups on this PC';
  else if (onPc) pushSub = 'This PC shows shop alerts as Windows notifications while BlitzMall runs — it stays in the tray when the window is closed';
  else if (pushBlocked) pushSub = isNative() ? 'Blocked — allow notifications for BlitzMall in phone settings' : 'Blocked — allow notifications for this site in your browser settings';
  else if (staffPushReason === 'ok' && staffPushRegistered) {
    pushSub = fcmInfo && fcmInfo.serverFcmConfigured === false
      ? 'Registered — but server push is not configured yet (the in-app feed still works)'
      : 'On — new orders, payments and stock alerts reach this device';
  } else if (!staffPushReason) pushSub = 'Checking…';
  else if (staffPushReason === 'not_asked') pushSub = 'Off — tap Turn on to get alerts on this device';
  else if (staffPushReason === 'unsupported') pushSub = "This browser can't get push alerts — use the Android app or the PC app";
  else if (staffPushReason === 'not_configured') pushSub = "Push isn't set up for the web version — use the Android app or the PC app";
  else if (staffPushReason === 'session_expired') pushSub = 'Sign in again to get alerts on this device';
  else pushSub = 'Not registered — tap Retry';
  let pushFix = null;
  if (onPc) pushFix = null;
  else if (pushBlocked) pushFix = phoneAlerts && phoneAlerts.available ? <PillButton onClick={() => openPhoneSettings('notifications')}>Open settings</PillButton> : null;
  else if (staffPushReason === 'not_asked') pushFix = <PillButton onClick={turnOnPush}>Turn on</PillButton>;
  else if (staffPushReason === 'error') pushFix = <PillButton onClick={turnOnPush}>Retry</PillButton>;
  // The closed-app guide is for the Android app only (phone makers' battery savers).
  const guide = isNative() ? phoneBrandGuide(phoneAlerts && phoneAlerts.manufacturer) : null;

  // ----- updates -----
  const [desktopInfo, setDesktopInfo] = useState(null);
  const [openAtLogin, setOpenAtLogin] = useState(null);
  const [closeToTray, setCloseToTray] = useState(null);
  const [updateStatus, setUpdateStatus] = useState('');
  const [updateReady, setUpdateReady] = useState(false);
  const [checking, setChecking] = useState(false);
  const [server, setServer] = useState(null);

  useEffect(() => {
    const d = desktop();
    if (d) {
      d.info().then(setDesktopInfo).catch(() => {});
      d.getOpenAtLogin().then(setOpenAtLogin).catch(() => {});
      // Older desktop builds have no tray — the row stays hidden there.
      if (typeof d.getCloseToTray === 'function') d.getCloseToTray().then(setCloseToTray).catch(() => {});
    }
    const u = updater();
    let off = null;
    if (u && typeof u.onStatus === 'function') {
      off = u.onStatus((st) => {
        if (!st) return;
        const s = st.status || st.state || st.type;
        if (s === 'checking') setUpdateStatus('Checking for updates…');
        else if (s === 'available') setUpdateStatus(`Downloading v${st.newVersion || ''}…`);
        else if (s === 'downloaded') { setUpdateStatus(`v${st.newVersion || ''} is ready — restart to finish`); setUpdateReady(true); setChecking(false); }
        else if (s === 'not-available' || s === 'up-to-date') { setUpdateStatus('You have the latest version'); setChecking(false); }
        else if (s === 'progress' && st.percent != null) setUpdateStatus(`Downloading… ${Math.round(st.percent)}%`);
        else if (s === 'error') { setUpdateStatus('Update check failed — try again later'); setChecking(false); }
      });
    }
    fetch(API_URL + '/health').then(r => r.json()).then(setServer).catch(() => setServer({ ok: false }));
    fetch(API_URL + '/notifications/status').then(r => r.json()).then(d => setSrvPush(d && typeof d === 'object' ? d : null)).catch(() => {});
    return () => { try { off && off(); } catch (e) {} };
  }, [API_URL]);

  const checkUpdates = async () => {
    setChecking(true);
    const u = updater();
    try {
      if (u) {
        setUpdateStatus('Checking for updates…');
        await u.checkForUpdates();
        setTimeout(() => setChecking(false), 30000);
        return;
      }
      if (isNative()) {
        const res = await fetch(API_URL + '/native-update');
        const latest = await res.json();
        const { CapacitorUpdater } = await import('@capgo/capacitor-updater');
        const cur = await CapacitorUpdater.current();
        if (!latest || !latest.version || (cur && cur.bundle && cur.bundle.version === latest.version)) {
          setUpdateStatus('You have the latest version');
        } else {
          setUpdateStatus('Downloading the update…');
          const bundle = await CapacitorUpdater.download({ url: latest.url, version: latest.version });
          await CapacitorUpdater.next({ id: bundle.id });
          setUpdateStatus('Update ready — it applies the next time you open the app');
          setUpdateReady(true);
        }
      } else {
        setUpdateStatus('The web version is always up to date — reloading…');
        setTimeout(() => window.location.reload(), 800);
      }
    } catch (e) {
      setUpdateStatus('Update check failed — try again later');
    }
    setChecking(false);
  };

  const applyUpdate = async () => {
    const u = updater();
    if (u && typeof u.install === 'function') { await u.install(); return; }
    if (isNative()) {
      try { const { CapacitorUpdater } = await import('@capgo/capacitor-updater'); await CapacitorUpdater.reload(); } catch (e) { window.location.reload(); }
      return;
    }
    window.location.reload();
  };

  const toggleOpenAtLogin = async (on) => {
    const d = desktop();
    if (!d) return;
    try { setOpenAtLogin(await d.setOpenAtLogin(on)); } catch (e) {}
  };
  const toggleCloseToTray = async (on) => {
    const d = desktop();
    if (!d || typeof d.setCloseToTray !== 'function') return;
    try { setCloseToTray(await d.setCloseToTray(on)); } catch (e) {}
  };

  const switchServer = (url) => {
    try { localStorage.setItem('blitz_api_url', url); } catch (e) {}
    window.location.reload();
  };

  const platform = updater() ? 'Windows desktop app' : isNative() ? 'Android app' : 'Web browser';

  const pwEnter = enterTo(() => { if (!pwBusy && pwReady) changePassword(); });

  return (
    <div className="ui-page" style={{ maxWidth: 820 }}>
      <SettingsGroup title="My account">
        <SettingsRow icon="👤" tone="orange" label={user?.name || user?.username} sub={`@${user?.username}${branchName ? ' · ' + branchName : ''}`} value={ROLE_LABEL[user?.role] || user?.role} />
        <SettingsRow icon="🔑" tone="gold" label="Change password" sub="Signs you out on every other device" onClick={() => { setPwOpen(o => !o); setPwMsg(''); }} />
        {pwOpen && (
          <>
            <div className="ui-field"><label>Current password</label><input type="password" autoFocus autoComplete="current-password" value={pw.current} onChange={e => setPw(p => ({ ...p, current: e.target.value }))} onKeyDown={pwEnter} /></div>
            <div className="ui-field"><label>New password</label><input type="password" autoComplete="new-password" value={pw.next} onChange={e => setPw(p => ({ ...p, next: e.target.value }))} onKeyDown={pwEnter} /></div>
            <div className="ui-field"><label>Repeat new password</label><input type="password" autoComplete="new-password" value={pw.confirm} onChange={e => setPw(p => ({ ...p, confirm: e.target.value }))} onKeyDown={pwEnter} /></div>
            {pwNeedsCode && <div className="ui-field"><label>Authenticator code (or a recovery code)</label><input type="text" autoComplete="one-time-code" placeholder="123456" value={pw.code} onChange={e => setPw(p => ({ ...p, code: e.target.value }))} onKeyDown={pwEnter} /></div>}
            <SettingsRow label="" right={<PillButton onClick={changePassword} disabled={pwBusy || !pwReady}>{pwBusy ? 'Saving…' : 'Save new password'}</PillButton>} />
          </>
        )}
        {pwMsg && <SettingsRow label={pwMsg} />}
        {appLock && (
          <SettingsRow icon="🔒" tone="purple" label="Change app-lock PIN"
            sub={appLock.hasFingerprint ? 'The 4-digit PIN that unlocks this app (fingerprint also works)' : 'The 4-digit PIN that unlocks this app when you reopen it'}
            onClick={() => appLock.changePin && appLock.changePin()} />
        )}
      </SettingsGroup>

      {mfa && mfa.available && (
        <SettingsGroup title="Security — two-step sign-in"
          footer={user?.role === 'owner'
            ? 'Strongly recommended for the owner: a stolen password alone can no longer open HQ. Once on, it stays on for the owner (you can move it to a new phone).'
            : 'After your password, HQ asks for a 6-digit code from an authenticator app (Google Authenticator, Microsoft Authenticator, Authy…).'}>
          <SettingsRow icon="🔐" tone={mfa.enabled ? 'green' : 'gold'} label="Two-step sign-in"
            sub={mfa.enabled
              ? `On${mfa.enabledAt ? ' since ' + new Date(mfa.enabledAt).toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi' }) : ''} · ${mfa.recoveryCodesLeft} recovery code(s) left`
              : 'Off — add a code from your phone to every sign-in'}
            right={mfa.enabled ? <span className="ui-row-value">✓ On</span> : <PillButton onClick={startMfaSetup} disabled={!!mfaSetup}>Set up</PillButton>} />
          {mfaSetup && (
            <>
              <div className="ui-field">
                <label>1. Scan this QR code with your authenticator app</label>
                <img src={mfaSetup.qr} alt="Two-step sign-in QR code" style={{ width: 200, height: 200, background: '#fff', borderRadius: 12, padding: 6, alignSelf: 'center' }} />
                <span style={{ fontSize: '.78rem', color: 'var(--muted)' }}>Can't scan? Enter this key instead: <b style={{ fontFamily: 'monospace', userSelect: 'all' }}>{mfaSetup.manualKey}</b></span>
              </div>
              <div className="ui-field">
                <label>2. Enter the 6-digit code it shows</label>
                <input type="text" inputMode="numeric" autoComplete="one-time-code" placeholder="123456" value={mfaCode} onChange={e => setMfaCode(e.target.value)}
                  onKeyDown={enterTo(() => { if (!mfaBusy && mfaCode.trim().length >= 6) activateMfa(); })} />
              </div>
              <SettingsRow label="" right={<span style={{ display: 'flex', gap: 8 }}>
                <PillButton kind="ghost" onClick={() => { setMfaSetup(null); setMfaCode(''); }}>Cancel</PillButton>
                <PillButton onClick={activateMfa} disabled={mfaBusy || mfaCode.trim().length < 6}>{mfaBusy ? 'Checking…' : 'Turn on'}</PillButton>
              </span>} />
            </>
          )}
          {recoveryCodes && (
            <div className="ui-field">
              <label>Recovery codes — save them now, they are shown only once</label>
              <span style={{ fontSize: '.78rem', color: 'var(--muted)' }}>Each code signs you in once if you lose your phone. Keep them somewhere safe (not on this device).</span>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 6, fontFamily: 'monospace', fontSize: '.95rem', userSelect: 'all' }}>
                {recoveryCodes.map(c => <span key={c}>{c}</span>)}
              </div>
              <span style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                <PillButton kind="ghost" onClick={copyRecoveryCodes}>Copy</PillButton>
                <PillButton onClick={() => setRecoveryCodes(null)}>I've saved them</PillButton>
              </span>
            </div>
          )}
          {mfa.enabled && !mfaSetup && (
            <>
              <SettingsRow icon="📱" label="Move to a new phone" sub="Set up a new authenticator app" onClick={startMfaSetup} />
              <SettingsRow icon="🧾" label="New recovery codes" sub="The old ones stop working" onClick={newRecoveryCodes} />
              {mfa.canDisable && <SettingsRow icon="🚫" label="Turn off two-step sign-in" danger onClick={disableMfa} />}
            </>
          )}
          {mfaMsg && <SettingsRow label={mfaMsg} />}
        </SettingsGroup>
      )}

      <SettingsGroup title="Notifications" footer="New orders, M-Pesa payments and stock alerts reach staff devices that have notifications on.">
        <SettingsRow icon="🔔" tone="gold" label="Alert sounds" sub="Chime when a new order or alert arrives"
          right={<Toggle checked={!muted} label="Alert sounds" onChange={(on) => setMuted(!on)} />} />
        <SettingsRow icon="📢" tone="orange" label="Stock alert banner" sub="Out-of-stock, low-stock and expiry strip under the header"
          right={<Toggle checked={showBanner} label="Stock alert banner" onChange={setShowBanner} />} />
        {osPermission !== 'unsupported' && !isNative() && (
          <SettingsRow icon="🖥️" tone={pcBlocked ? 'red' : 'blue'} label="Desktop pop-ups" sub={popupSub} right={popupFix} />
        )}
        <SettingsRow icon="📲" tone={pcBlocked || pushBlocked || staffPushReason === 'error' ? 'red' : 'green'} label={onPc ? 'Alerts on this PC' : 'Push on this device'} sub={pushSub}
          right={<span style={{ display: 'flex', gap: 8 }}>
            {pushFix}
            <PillButton kind="ghost" onClick={runPushTest} disabled={testBusy}>{testBusy ? 'Sending…' : 'Send test'}</PillButton>
          </span>} />
        {pushMsg && <SettingsRow label={pushMsg} />}
        {guide && (
          <SettingsRow icon="🔋" tone="orange" label="Get alerts when the app is closed"
            sub={phoneAlerts && phoneAlerts.available && phoneAlerts.ignoringBatteryOptimizations
              ? `Battery: unrestricted ✓ · ${guide.brand} — check auto-start too`
              : `${guide.brand} phones can stop alerts once the app is swiped away — ${guide.steps.length} quick fixes`}
            onClick={() => setGuideOpen(o => !o)} />
        )}
        {guide && guideOpen && (
          <div className="ui-field">
            <label>{guide.brand}: do this once</label>
            <ol style={{ margin: 0, paddingLeft: 20, fontSize: '.85rem', lineHeight: 1.5 }}>
              {guide.steps.map((step, i) => <li key={i}>{step}</li>)}
            </ol>
            {phoneAlerts && phoneAlerts.available && (
              <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
                <PillButton kind="ghost" onClick={() => openPhoneSettings('battery')}>Battery: allow background</PillButton>
                <PillButton kind="ghost" onClick={() => openPhoneSettings('autostart')}>Auto-start</PillButton>
              </span>
            )}
          </div>
        )}
      </SettingsGroup>

      <SettingsGroup title="Display">
        <SettingsRow icon="🏎️" tone="purple" label="Performance mode" sub="Turns off blur and animations — faster on older PCs and phones"
          right={<Toggle checked={perfMode} label="Performance mode" onChange={setPerfMode} />} />
      </SettingsGroup>

      {desktop() && (
        <SettingsGroup title="Desktop app">
          <SettingsRow icon="🚀" tone="orange" label="Open when Windows starts" sub="Starts in the tray when you sign in to Windows, so alerts arrive from the start"
            right={openAtLogin === null ? null : <Toggle checked={openAtLogin} label="Open at login" onChange={toggleOpenAtLogin} />} />
          {closeToTray !== null && (
            <SettingsRow icon="📥" tone="blue" label="Keep running when closed" sub="Closing the window tucks BlitzMall into the system tray so order and stock alerts keep arriving"
              right={<Toggle checked={closeToTray} label="Keep running when closed" onChange={toggleCloseToTray} />} />
          )}
        </SettingsGroup>
      )}

      <SettingsGroup title="Server connection" footer="Only switch to the local server when developing. Changing it reloads the app.">
        <SettingsRow icon="☁️" tone="blue" label="Live cloud server" sub="blitzmall-backend.onrender.com"
          right={API_URL === LIVE_API ? <span className="ui-row-value">✓ In use</span> : <PillButton kind="ghost" onClick={() => switchServer(LIVE_API)}>Use</PillButton>} />
        {!isNative() && (
          <SettingsRow icon="💻" label="Local development server" sub={API_URL !== LIVE_API ? API_URL.replace(/^https?:\/\//, '').replace(/\/api$/, '') : `${window.location.hostname || 'localhost'}:5000`}
            right={API_URL !== LIVE_API ? <span className="ui-row-value">✓ In use</span> : <PillButton kind="ghost" onClick={() => switchServer(`http://${window.location.hostname || 'localhost'}:5000/api`)}>Use</PillButton>} />
        )}
        <SettingsRow icon={server && server.ok ? '🟢' : server ? '🔴' : '⏳'} label="Server status"
          value={server ? (server.ok ? `Online · v${server.version || '?'}${server.commit ? ' · ' + server.commit : ''}` : 'Unreachable') : 'Checking…'} />
      </SettingsGroup>

      <SettingsGroup title="App & updates" footer={updateStatus || null}>
        <SettingsRow icon="🔄" tone="blue" label="Check for updates" sub={updater() ? 'Downloads silently and installs on restart' : isNative() ? 'Applies the next time you open the app' : 'Reloads the latest version'}
          right={<PillButton onClick={checkUpdates} disabled={checking}>{checking ? 'Checking…' : 'Check'}</PillButton>} />
        {updateReady && (
          <SettingsRow icon="✅" tone="green" label="Restart to update" right={<PillButton kind="success" onClick={applyUpdate}>Restart now</PillButton>} />
        )}
        <SettingsRow icon="🏷️" label="Version" value={`v${APP_VERSION}${desktopInfo && desktopInfo.version ? ` · desktop ${desktopInfo.version}` : ''}`} />
        <SettingsRow icon="💡" label="Running as" value={platform} />
      </SettingsGroup>

      {user?.role === 'owner' && (
        <SettingsGroup title="Wallet ledger" footer="Every shilling of customer wallet cash is recorded in an append-only ledger. The check confirms each wallet balance matches its history.">
          <SettingsRow icon="🧾" tone="green" label="Check wallet balances"
            sub={walletAudit && !walletAudit.error
              ? `${walletAudit.accounts} wallet(s) · KES ${Number(walletAudit.totalBalance || 0).toLocaleString()} held · ${walletAudit.entries} ledger entries`
              : 'Compare every balance with its transaction history'}
            right={<PillButton onClick={runWalletAudit} disabled={walletBusy}>{walletBusy ? 'Checking…' : 'Check'}</PillButton>} />
          {walletAudit && walletAudit.error && <SettingsRow icon="⚠️" label={walletAudit.error} />}
          {walletAudit && !walletAudit.error && walletAudit.ok && <SettingsRow icon="✅" tone="green" label="All wallets match the ledger" />}
          {walletAudit && !walletAudit.error && !walletAudit.ok && walletAudit.mismatches.slice(0, 20).map(m => (
            <SettingsRow key={m.phone} icon="❗" danger label={m.phone}
              sub={`Balance KES ${m.balance} · ledger KES ${m.ledger}${m.cardMissing ? ' · loyalty card missing' : ''}`}
              value={`${m.difference > 0 ? '+' : ''}${m.difference}`} />
          ))}
        </SettingsGroup>
      )}

      {onExit && (
        <SettingsGroup title="Switch">
          <SettingsRow icon="🛍️" tone="orange" label="Open the customer shop" sub="You stay signed in to HQ" onClick={onExit} />
        </SettingsGroup>
      )}

      <SettingsGroup title="Session" footer="Signing out everywhere ends your sessions on every phone and PC — handy if a device is lost.">
        <SettingsRow icon="↩️" label="Sign out" danger onClick={() => setConfirm('signout')} />
        <SettingsRow icon="🛡️" label="Sign out of all my devices" danger onClick={() => setConfirm('everywhere')} />
      </SettingsGroup>

      <p className="ui-group-footer" style={{ textAlign: 'center', marginTop: 18 }}>Blitz Mall HQ v{APP_VERSION}</p>

      <ConfirmSheet open={confirm === 'signout'} title="Sign out of Blitz Mall HQ?" confirmLabel="Sign out" danger
        onCancel={() => setConfirm(null)} onConfirm={() => { setConfirm(null); logout(); }} />
      <ConfirmSheet open={confirm === 'everywhere'} title="Sign out of all your devices?" message="Every phone and PC signed in as you will need your password again." confirmLabel="Sign out everywhere" danger
        onCancel={() => setConfirm(null)} onConfirm={() => { setConfirm(null); signOutEverywhere(); }} />
    </div>
  );
}
