package dev.bizzi.app;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.os.Handler;
import android.os.Looper;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;
import androidx.core.content.pm.PackageInfoCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.WebViewListener;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Iterator;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Downloaded ui layers (docs/fleet-updates.md §6.4), exposed to the page as {@code window.bizziNative.ui}
 * (src/bridge/ui.ts) and called by the update client.
 *
 * The WebView is pointed at a layer with Capacitor's own mechanism: {@code WebViewLocalServer.hostFiles}
 * while running, and the {@code CapWebViewSettings/serverBasePath} preference (what the WebView plugin's
 * persistServerBasePath writes) for the next launch, which Bridge applies when it starts, and drops by
 * itself after an APK update. {@link #prepareLaunch} decides that preference before the Bridge reads it.
 *
 * Fallback to the bundled ui (assets/public): a layer whose dir is unusable at launch, one whose trial
 * was still open when the app last stopped, one whose page doesn't call {@code ready()} (native-bridge.js
 * does once the ui has mounted into #root) within {@link #READY_TIMEOUT_MS}, or whose renderer dies first.
 */
@CapacitorPlugin(name = "BizziUi")
public class BizziUiPlugin extends Plugin {

    /**
     * The native bridge's API level (window.bizziNative.shellApi; NATIVE_API in src/bridge/bridge.ts must
     * match, test/native.test.ts checks). Bump it when the bridge or a native plugin changes in a way a ui
     * relies on; a ui layer that needs more is never activated.
     *
     * 1: shellApi itself and window.bizziNative.ui (stage, activate, revert, prune, state).
     */
    public static final int NATIVE_API = 1;
    public static final long READY_TIMEOUT_MS = 20_000;
    static final String ASSET_DIR = "public";
    static final String WEBVIEW_PREFS = com.getcapacitor.plugin.WebView.WEBVIEW_PREFS_NAME;
    static final String SERVER_PATH = com.getcapacitor.plugin.WebView.CAP_SERVER_PATH;
    static final long MAX_DOWNLOAD_BYTES = 256L * 1024 * 1024;
    private static final String TAG = "BizziUi";

    private UiLayerStore store;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    /** The layer the WebView is served from right now; null: the bundled ui. */
    private volatile String serving;
    /** Whether `serving` has been read from the local server (it doesn't exist yet when load() runs). */
    private boolean servingKnown;
    /** Set while a page served from a layer hasn't reported ready. */
    private Runnable watchdog;

    public static UiLayerStore storeFor(Context ctx) {
        return new UiLayerStore(new File(ctx.getFilesDir(), "ui"), NATIVE_API, appVersion(ctx));
    }

    static String appVersion(Context ctx) {
        try {
            PackageInfo p = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            return PackageInfoCompat.getLongVersionCode(p) + "/" + (p.versionName == null ? "" : p.versionName);
        } catch (Exception e) {
            return "unknown";
        }
    }

    /** The APK's versionName (the release version, e.g. 0.2.1-dev.7; local builds 0.0.0-local), or null. */
    static String versionName(Context ctx) {
        try {
            return ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName;
        } catch (Exception e) {
            return null;
        }
    }

    /** MainActivity, before the Bridge starts: which ui this launch serves. Any error means the bundled one. */
    public static void prepareLaunch(Activity activity) {
        String path = "";
        try {
            UiLayerStore store = storeFor(activity);
            UiLayerStore.Ref ref = store.resolveAtLaunch();
            if (ref != null) path = store.dirOf(ref.id).getAbsolutePath();
            UiLayerStore.State s = store.readState();
            if (ref == null && s.failureId != null) Logger.info(TAG, "serving the bundled ui; last failure: " + s.failureReason);
        } catch (Exception e) {
            Logger.error(TAG, "ui layer state unreadable; serving the bundled ui", e);
        }
        persistServerPath(activity, path);
    }

    static void persistServerPath(Context ctx, String path) {
        SharedPreferences prefs = ctx.getSharedPreferences(WEBVIEW_PREFS, Activity.MODE_PRIVATE);
        prefs.edit().putString(SERVER_PATH, path).commit();
    }

    /** The loaded plugin, for the WebView listener MainActivity registers on the Bridge builder. */
    private static volatile BizziUiPlugin instance;

    @Override
    public void load() {
        store = storeFor(getContext());
        instance = this;
    }

    /**
     * Page events for the watchdog. Registered by MainActivity on its Bridge builder: Bridge.Builder.create()
     * replaces the Bridge's listener list after plugins load, so one added in load() would be dropped.
     */
    public static WebViewListener webViewListener() {
        return new WebViewListener() {
            @Override
            public void onPageStarted(WebView webView) {
                BizziUiPlugin p = instance;
                if (p != null) p.armWatchdog();
            }

            @Override
            public boolean onRenderProcessGone(WebView webView, RenderProcessGoneDetail detail) {
                BizziUiPlugin p = instance;
                if (p != null) p.rendererGone();
                return false;
            }
        };
    }

    /** The app goes down with the renderer: if the ui hadn't come up, the next launch serves the bundled one. */
    private void rendererGone() {
        String id = serving;
        if (id == null || watchdog == null) return;
        try {
            store.fail(id, "the WebView renderer died before the ui came up");
        } catch (IOException ignored) {}
        persistServerPath(getContext(), "");
    }

    // --- methods for the page -----------------------------------------------------------------------

    @PluginMethod
    public void getState(PluginCall call) {
        io.execute(() -> call.resolve(stateJson(store.readState())));
    }

    /** { id, url, headers?, shellApi }: download the layer, check it against id and unpack it. */
    @PluginMethod
    public void stage(PluginCall call) {
        String id = UiLayerStore.normalizeId(call.getString("id"));
        String url = call.getString("url");
        int needs = call.getInt("shellApi", 0);
        JSObject headers = call.getObject("headers", new JSObject());
        if (id == null || url == null || !(url.startsWith("https://") || url.startsWith("http://"))) {
            call.reject("stage needs an id (sha256) and an http(s) url", "bad-id");
            return;
        }
        io.execute(() -> {
            File tmp = new File(getContext().getCacheDir(), "ui-" + id + ".tar.gz");
            try {
                if (store.staged(id) == null) {
                    download(url, headers, tmp);
                    store.stage(id, tmp, needs, bundledBridge());
                }
                UiLayerStore.Ref ref = store.staged(id);
                JSObject ret = new JSObject();
                ret.put("id", ref.id);
                ret.put("shellApi", ref.shellApi);
                call.resolve(ret);
            } catch (UiLayerStore.UiLayerException e) {
                call.reject(e.getMessage(), e.code);
            } catch (Exception e) {
                call.reject("ui layer download failed: " + e.getMessage(), "download-failed");
            } finally {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        });
    }

    /** { id }: serve a staged ui and move the page onto it (a reload: same route, same localStorage). */
    @PluginMethod
    public void activate(PluginCall call) {
        String id = call.getString("id");
        io.execute(() -> {
            try {
                UiLayerStore.State s = store.activate(id);
                call.resolve(stateJson(s));
                switchTo(s.current);
            } catch (UiLayerStore.UiLayerException e) {
                call.reject(e.getMessage(), e.code);
            } catch (IOException e) {
                call.reject(e.getMessage(), "io");
            }
        });
    }

    @PluginMethod
    public void revert(PluginCall call) {
        io.execute(() -> {
            try {
                UiLayerStore.State s = store.revert();
                call.resolve(stateJson(s));
                switchTo(s.current);
            } catch (IOException e) {
                call.reject(e.getMessage(), "io");
            }
        });
    }

    @PluginMethod
    public void prune(PluginCall call) {
        io.execute(() -> {
            List<String> removed = store.prune();
            JSObject ret = new JSObject();
            ret.put("removed", new JSArray(removed));
            call.resolve(ret);
        });
    }

    /** native-bridge.js: the ui has mounted. Ends the watchdog, and the trial of a newly activated ui. */
    @PluginMethod
    public void ready(PluginCall call) {
        main.post(() -> {
            if (watchdog != null) {
                main.removeCallbacks(watchdog);
                watchdog = null;
                if (serving != null) Logger.info(TAG, "downloaded ui came up: " + serving);
            }
        });
        io.execute(() -> {
            try {
                if (serving != null) store.markReady();
            } catch (IOException ignored) {}
            call.resolve();
        });
    }

    // --- internals ----------------------------------------------------------------------------------

    private void armWatchdog() {
        main.post(() -> {
            if (!servingKnown) {
                servingKnown = true;
                UiLayerStore.State s = store.readState();
                String base = bridge.getServerBasePath();
                if (s.current != null && store.dirOf(s.current.id).getAbsolutePath().equals(base)) serving = s.current.id;
            }
            if (watchdog != null) main.removeCallbacks(watchdog);
            watchdog = null;
            String id = serving;
            if (id == null) return;
            watchdog = () -> {
                watchdog = null;
                if (id.equals(serving)) fallBack(id, "the page didn't start within " + (READY_TIMEOUT_MS / 1000) + " s");
            };
            main.postDelayed(watchdog, READY_TIMEOUT_MS);
        });
    }

    private void fallBack(String id, String reason) {
        Logger.error(TAG, "downloaded ui " + id + " failed (" + reason + "); falling back to the bundled ui", null);
        io.execute(() -> {
            try {
                store.fail(id, reason);
            } catch (IOException e) {
                Logger.error(TAG, "could not record the ui failure", e);
            }
            switchTo(null);
        });
    }

    /** Serve ref (null: the bundled ui) now and on the next launch, and reload the page onto it. */
    private void switchTo(UiLayerStore.Ref ref) {
        String path = ref == null ? "" : store.dirOf(ref.id).getAbsolutePath();
        persistServerPath(getContext(), path);
        main.post(() -> {
            if (watchdog != null) main.removeCallbacks(watchdog);
            watchdog = null;
            servingKnown = true;
            serving = ref == null ? null : ref.id;
            if (ref == null) bridge.getLocalServer().hostAssets(ASSET_DIR);
            else bridge.getLocalServer().hostFiles(path);
            // reload() keeps the URL, so the hash route stays; localStorage (drafts) belongs to the origin.
            bridge.getWebView().reload();
        });
    }

    private byte[] bundledBridge() throws IOException {
        try (InputStream in = getContext().getAssets().open(ASSET_DIR + "/" + BridgeInjector.BRIDGE_FILE)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return out.toByteArray();
        }
    }

    private static void download(String url, JSObject headers, File to) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(15_000);
        c.setReadTimeout(60_000);
        for (Iterator<String> it = headers.keys(); it.hasNext(); ) {
            String k = it.next();
            String v = headers.getString(k);
            if (v != null) c.setRequestProperty(k, v);
        }
        try {
            int code = c.getResponseCode();
            if (code / 100 != 2) throw new IOException("HTTP " + code);
            long total = 0;
            try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(to)) {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) {
                    total += n;
                    if (total > MAX_DOWNLOAD_BYTES) throw new IOException("layer larger than " + MAX_DOWNLOAD_BYTES + " bytes");
                    out.write(buf, 0, n);
                }
            }
        } finally {
            c.disconnect();
        }
    }

    private JSObject stateJson(UiLayerStore.State s) {
        JSObject o = new JSObject();
        o.put("shellApi", NATIVE_API);
        o.put("appVersion", orNull(versionName(getContext())));
        o.put("active", orNull(serving));
        o.put("current", orNull(refJson(s.current)));
        o.put("previous", orNull(refJson(s.previous)));
        o.put("trial", s.trial);
        if (s.failureId != null) {
            JSObject f = new JSObject();
            f.put("id", s.failureId);
            f.put("reason", s.failureReason);
            f.put("at", s.failureAt);
            o.put("lastFailure", f);
        } else o.put("lastFailure", JSONObject.NULL);
        return o;
    }

    private static Object orNull(Object v) {
        return v == null ? JSONObject.NULL : v;
    }

    private static JSObject refJson(UiLayerStore.Ref r) {
        if (r == null) return null;
        JSObject o = new JSObject();
        o.put("id", r.id);
        o.put("shellApi", r.shellApi);
        return o;
    }
}
