package com.blitzmall.shop;

import android.app.Activity;
import android.app.ActivityManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.Locale;
import org.json.JSONObject;

/**
 * "DeviceAlerts" — lets the web app see whether this phone will really show
 * BlitzMall alerts, and open the settings screens that fix it: the app's
 * notification settings, the battery-optimisation list and the phone maker's
 * auto-start manager. Tecno/Infinix/itel, Xiaomi, Oppo, Vivo and Huawei phones
 * kill swiped-away apps, and a killed app gets no pushes until it is opened
 * again unless the user allows it to auto-start / run in the background.
 *
 * Every method resolves (never rejects), so an odd ROM can't break the JS side.
 * Registered in MainActivity; used from src/push.js via registerPlugin('DeviceAlerts').
 */
@CapacitorPlugin(name = "DeviceAlerts")
public class DeviceAlertsPlugin extends Plugin {

    // Same channel the JS creates before registering for pushes (and the
    // manifest's default_notification_channel_id).
    private static final String ALERTS_CHANNEL_ID = "blitzmall_alerts";

    // Phone makers' auto-start / background-launch screens: { brand, package, activity }.
    // They move between ROM versions, so each is just tried in turn; the ones for
    // this phone's brand go first. Packages are also listed under <queries> in
    // AndroidManifest.xml (Android 11+ package visibility).
    private static final String[][] AUTOSTART_TARGETS = {
        { "xiaomi", "com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity" },
        { "transsion", "com.transsion.phonemaster", "com.cyin.himgr.autostart.AutoStartActivity" },
        { "oppo", "com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity" },
        { "oppo", "com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity" },
        { "oppo", "com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity" },
        { "oneplus", "com.oneplus.security", "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity" },
        { "vivo", "com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity" },
        { "vivo", "com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager" },
        { "huawei", "com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity" },
        { "huawei", "com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity" },
        { "samsung", "com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity" },
        { "samsung", "com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity" }
    };

    /**
     * { manufacturer, brand, model, sdk, notificationsEnabled, ignoringBatteryOptimizations,
     *   channelEnabled, backgroundRestricted } — a value the phone can't report is null.
     */
    @PluginMethod
    public void status(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("manufacturer", safe(Build.MANUFACTURER));
        ret.put("brand", safe(Build.BRAND));
        ret.put("model", safe(Build.MODEL));
        ret.put("sdk", Build.VERSION.SDK_INT);
        ret.put("notificationsEnabled", JSONObject.NULL);
        ret.put("ignoringBatteryOptimizations", JSONObject.NULL);
        ret.put("channelEnabled", JSONObject.NULL);
        ret.put("backgroundRestricted", JSONObject.NULL);

        Context context = getContext();
        if (context == null) {
            call.resolve(ret);
            return;
        }

        try {
            ret.put("notificationsEnabled", NotificationManagerCompat.from(context).areNotificationsEnabled());
        } catch (Exception e) {
            Logger.warn(getLogTag(), "notificationsEnabled check failed: " + e.getMessage());
        }

        try {
            PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                ret.put("ignoringBatteryOptimizations", pm.isIgnoringBatteryOptimizations(context.getPackageName()));
            }
        } catch (Exception e) {
            Logger.warn(getLogTag(), "battery optimisation check failed: " + e.getMessage());
        }

        // The user can switch off just the "BlitzMall Alerts" channel while app
        // notifications stay on. null = channel not created yet (or Android < 8).
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
                NotificationChannel channel = nm != null ? nm.getNotificationChannel(ALERTS_CHANNEL_ID) : null;
                if (channel != null) {
                    ret.put("channelEnabled", channel.getImportance() != NotificationManager.IMPORTANCE_NONE);
                }
            } catch (Exception e) {
                Logger.warn(getLogTag(), "channel check failed: " + e.getMessage());
            }
        }

        // Battery "Restricted" (Android 9+) stops a swiped-away app from receiving pushes.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                ActivityManager am = (ActivityManager) context.getSystemService(Context.ACTIVITY_SERVICE);
                if (am != null) {
                    ret.put("backgroundRestricted", am.isBackgroundRestricted());
                }
            } catch (Exception e) {
                Logger.warn(getLogTag(), "background restriction check failed: " + e.getMessage());
            }
        }

        call.resolve(ret);
    }

    /** The app's notification settings (Android 8+), else the app details screen. → { opened, target } */
    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                intent.putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
                if (tryStart(intent)) {
                    call.resolve(result(true, "notifications"));
                    return;
                }
            }
        } catch (Exception e) {
            Logger.warn(getLogTag(), "openNotificationSettings failed: " + e.getMessage());
        }
        resolveWithAppDetails(call);
    }

    /**
     * The system "Battery optimisation" list, where the user can set BlitzMall to
     * "Don't optimise". Needs no special permission (unlike the direct
     * REQUEST_IGNORE_BATTERY_OPTIMIZATIONS dialog). → { opened, target }
     */
    @PluginMethod
    public void openBatterySettings(PluginCall call) {
        try {
            if (tryStart(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))) {
                call.resolve(result(true, "battery_optimization"));
                return;
            }
        } catch (Exception e) {
            Logger.warn(getLogTag(), "openBatterySettings failed: " + e.getMessage());
        }
        resolveWithAppDetails(call);
    }

    /**
     * The phone maker's auto-start manager when one is found, else the app
     * details screen. → { opened, target } (target = "package/activity" or "app_details")
     */
    @PluginMethod
    public void openAutostart(PluginCall call) {
        try {
            String brand = brandKey();
            // Two passes: this phone's brand first, then every other known screen
            // (rebadged phones often carry another maker's security app).
            for (int pass = 0; pass < 2; pass++) {
                for (String[] target : AUTOSTART_TARGETS) {
                    boolean sameBrand = target[0].equals(brand);
                    if ((pass == 0) != sameBrand) continue;
                    ComponentName component = new ComponentName(target[1], target[2]);
                    Intent intent = new Intent();
                    intent.setComponent(component);
                    if (tryStart(intent)) {
                        call.resolve(result(true, component.flattenToShortString()));
                        return;
                    }
                }
            }
        } catch (Exception e) {
            Logger.warn(getLogTag(), "openAutostart failed: " + e.getMessage());
        }
        resolveWithAppDetails(call);
    }

    // ── helpers ──────────────────────────────────────────────────────────

    /** Last resort for every "open" method: Settings → Apps → BlitzMall. */
    private void resolveWithAppDetails(PluginCall call) {
        boolean opened = false;
        try {
            Intent intent = new Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:" + getContext().getPackageName())
            );
            opened = tryStart(intent);
        } catch (Exception e) {
            Logger.warn(getLogTag(), "app details settings failed: " + e.getMessage());
        }
        call.resolve(result(opened, opened ? "app_details" : null));
    }

    /**
     * Starts the screen; false when this phone doesn't have it, it isn't exported
     * (SecurityException) or the ROM refuses for any other reason.
     */
    private boolean tryStart(Intent intent) {
        try {
            Activity activity = getActivity();
            if (activity != null) {
                activity.startActivity(intent);
            } else {
                // No activity to launch from: an application context needs a new task.
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(intent);
            }
            return true;
        } catch (Exception e) {
            Logger.debug(getLogTag(), "Can't open " + intent + ": " + e.getMessage());
            return false;
        }
    }

    private static JSObject result(boolean opened, String target) {
        JSObject ret = new JSObject();
        ret.put("opened", opened);
        if (target != null) {
            ret.put("target", target);
        } else {
            ret.put("target", JSONObject.NULL);
        }
        return ret;
    }

    /** Which AUTOSTART_TARGETS brand this phone is ("" when none matches). */
    private static String brandKey() {
        String id = (safe(Build.MANUFACTURER) + " " + safe(Build.BRAND)).toLowerCase(Locale.ROOT);
        if (id.contains("xiaomi") || id.contains("redmi") || id.contains("poco")) return "xiaomi";
        if (id.contains("tecno") || id.contains("infinix") || id.contains("itel") || id.contains("transsion")) return "transsion";
        if (id.contains("oneplus")) return "oneplus";
        if (id.contains("oppo") || id.contains("realme")) return "oppo";
        if (id.contains("vivo") || id.contains("iqoo")) return "vivo";
        if (id.contains("huawei") || id.contains("honor")) return "huawei";
        if (id.contains("samsung")) return "samsung";
        return "";
    }

    private static String safe(String value) {
        return value == null ? "" : value;
    }
}
