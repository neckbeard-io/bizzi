package dev.bizzi.app;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Properties;

/**
 * Downloaded ui layers on the phone (docs/fleet-updates.md §6.4), the Android twin of the desktop's
 * apps/desktop/src/ui-layer/store.ts:
 *
 *   <files>/ui/<id>/               one ui: the layer's files plus native-bridge.js (added when staged)
 *   <files>/ui/<id>/.complete      written last when staging: the shell API level it needs
 *   <files>/ui/<id>.tmp-*          staging in progress
 *   <files>/ui/state.properties    current / previous ui, trial, last failure
 *
 * {@code <id>} is the sha256 of the layer's .tar.gz (64 lowercase hex); staging checks the file against it.
 * A newly activated ui is on trial until the page reports it came up ({@link #markReady}); a trial still
 * open at the next launch means it never did (the app died first), and the launch falls back to the
 * bundled ui. Plain Java (no Android types), so it runs in JVM unit tests.
 */
public final class UiLayerStore {

    public static final String STATE_FILE = "state.properties";
    public static final String COMPLETE_FILE = ".complete";

    /** A ui and the shell (native bridge) API level it needs. */
    public static final class Ref {
        public final String id;
        public final int shellApi;

        Ref(String id, int shellApi) {
            this.id = id;
            this.shellApi = shellApi;
        }
    }

    public static final class State {
        public Ref current;
        public Ref previous;
        /** The app build `current` was activated under; an app update goes back to its bundled ui. */
        public String appVersion;
        /** `current` hasn't reported that it came up yet. */
        public boolean trial;
        public String failureId;
        public String failureReason;
        public String failureAt;
        public String updatedAt;
    }

    public static final class UiLayerException extends Exception {
        /** bad-id, hash-mismatch, invalid-layer, not-staged, needs-shell */
        public final String code;

        UiLayerException(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    public final File root;
    private final int shellApi;
    private final String appVersion;

    /**
     * @param root       the ui dir ({@code <files>/ui})
     * @param shellApi   this app's native bridge API level ({@link BizziUiPlugin#NATIVE_API})
     * @param appVersion this APK's versionCode/versionName
     */
    public UiLayerStore(File root, int shellApi, String appVersion) {
        this.root = root;
        this.shellApi = shellApi;
        this.appVersion = appVersion;
    }

    /** "sha256:<hex>" or "<hex>" to the 64-hex id, or null. */
    public static String normalizeId(String id) {
        if (id == null) return null;
        String hex = id.startsWith("sha256:") ? id.substring(7) : id;
        return hex.matches("[0-9a-f]{64}") ? hex : null;
    }

    public File dirOf(String id) {
        return new File(root, id);
    }

    public synchronized State readState() {
        State s = new State();
        Properties p = new Properties();
        File f = new File(root, STATE_FILE);
        if (f.isFile()) {
            try (InputStream in = new FileInputStream(f)) {
                p.load(in);
            } catch (IOException ignored) {
                return s;
            }
        }
        s.current = ref(p, "current");
        s.previous = ref(p, "previous");
        s.appVersion = p.getProperty("appVersion");
        s.trial = "true".equals(p.getProperty("trial"));
        s.failureId = p.getProperty("failureId");
        s.failureReason = p.getProperty("failureReason");
        s.failureAt = p.getProperty("failureAt");
        s.updatedAt = p.getProperty("updatedAt");
        return s;
    }

    private static Ref ref(Properties p, String key) {
        String id = normalizeId(p.getProperty(key));
        if (id == null) return null;
        try {
            return new Ref(id, Integer.parseInt(p.getProperty(key + "ShellApi", "0")));
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private synchronized State write(State s) throws IOException {
        if (!root.isDirectory() && !root.mkdirs()) throw new IOException("can't create " + root);
        Properties p = new Properties();
        if (s.current != null) {
            p.setProperty("current", s.current.id);
            p.setProperty("currentShellApi", Integer.toString(s.current.shellApi));
            if (s.appVersion != null) p.setProperty("appVersion", s.appVersion);
            if (s.trial) p.setProperty("trial", "true");
        } else {
            s.appVersion = null;
            s.trial = false;
        }
        if (s.previous != null) {
            p.setProperty("previous", s.previous.id);
            p.setProperty("previousShellApi", Integer.toString(s.previous.shellApi));
        }
        if (s.failureId != null) {
            p.setProperty("failureId", s.failureId);
            p.setProperty("failureReason", s.failureReason == null ? "" : s.failureReason);
            p.setProperty("failureAt", s.failureAt == null ? "" : s.failureAt);
        }
        s.updatedAt = Instant.now().toString();
        p.setProperty("updatedAt", s.updatedAt);
        File tmp = new File(root, STATE_FILE + ".tmp");
        try (OutputStream out = new FileOutputStream(tmp)) {
            p.store(out, "bizzi ui layers");
        }
        Files.move(tmp.toPath(), new File(root, STATE_FILE).toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        return s;
    }

    /** The staged ui id (complete, with index.html), or null. */
    public Ref staged(String id) {
        File dir = dirOf(id);
        File complete = new File(dir, COMPLETE_FILE);
        if (!complete.isFile() || !new File(dir, "index.html").isFile()) return null;
        try {
            String text = new String(Files.readAllBytes(complete.toPath()), StandardCharsets.UTF_8).trim();
            return new Ref(id, Math.max(0, Integer.parseInt(text.isEmpty() ? "0" : text)));
        } catch (IOException | NumberFormatException e) {
            return null;
        }
    }

    /**
     * Unpacks the layer at tarGz into ui/&lt;id&gt;/: checks its sha256 against id, extracts into a temp dir,
     * requires index.html, adds native-bridge.js (bridgeJs: the APK's own copy) and its script tag, writes
     * .complete last and renames the dir into place. An id that is already staged is left as it is.
     */
    public Ref stage(String id, File tarGz, int needsShellApi, byte[] bridgeJs) throws UiLayerException {
        String hex = normalizeId(id);
        if (hex == null) throw new UiLayerException("bad-id", "not a ui layer id: " + id);
        Ref have = staged(hex);
        if (have != null) return have;
        if (needsShellApi < 0) throw new UiLayerException("invalid-layer", "bad shellApi: " + needsShellApi);
        String got;
        try {
            got = sha256(tarGz);
        } catch (IOException e) {
            throw new UiLayerException("invalid-layer", "can't read the layer: " + e.getMessage());
        }
        if (!got.equals(hex)) throw new UiLayerException("hash-mismatch", "ui layer " + hex.substring(0, 12) + ": the file's sha256 is " + got.substring(0, 12));
        File tmp = new File(root, hex + ".tmp-" + System.nanoTime());
        try {
            try (InputStream in = new FileInputStream(tarGz)) {
                UiLayerTar.extractTarGz(in, tmp);
            }
            File index = new File(tmp, "index.html");
            if (!index.isFile()) throw new UiLayerException("invalid-layer", "ui layer " + hex.substring(0, 12) + " has no index.html");
            File bridge = new File(tmp, BridgeInjector.BRIDGE_FILE);
            if (bridge.exists()) throw new UiLayerException("invalid-layer", "ui layer already contains " + BridgeInjector.BRIDGE_FILE);
            Files.write(bridge.toPath(), bridgeJs);
            String html = new String(Files.readAllBytes(index.toPath()), StandardCharsets.UTF_8);
            Files.write(index.toPath(), BridgeInjector.inject(html).getBytes(StandardCharsets.UTF_8));
            Files.write(new File(tmp, COMPLETE_FILE).toPath(), Integer.toString(needsShellApi).getBytes(StandardCharsets.UTF_8));
            deleteTree(dirOf(hex));
            Files.move(tmp.toPath(), dirOf(hex).toPath(), StandardCopyOption.ATOMIC_MOVE);
        } catch (UiLayerException e) {
            deleteTree(tmp);
            throw e;
        } catch (IOException | RuntimeException e) {
            deleteTree(tmp);
            throw new UiLayerException("invalid-layer", "ui layer " + hex.substring(0, 12) + ": " + e.getMessage());
        }
        return new Ref(hex, needsShellApi);
    }

    /** Why ref can't be served by this shell, or null when it can. */
    public UiLayerException refusal(Ref ref) {
        if (staged(ref.id) == null) return new UiLayerException("not-staged", "ui " + ref.id.substring(0, 12) + " is not staged");
        if (ref.shellApi > shellApi) {
            return new UiLayerException("needs-shell", "ui " + ref.id.substring(0, 12) + " needs native API " + ref.shellApi + "; this app has " + shellApi);
        }
        return null;
    }

    /** Makes id the active ui, on trial; the old one becomes previous. */
    public State activate(String id) throws UiLayerException, IOException {
        String hex = normalizeId(id);
        if (hex == null) throw new UiLayerException("bad-id", "not a ui layer id: " + id);
        Ref ref = staged(hex);
        if (ref == null) throw new UiLayerException("not-staged", "ui " + hex.substring(0, 12) + " is not staged");
        UiLayerException refused = refusal(ref);
        if (refused != null) throw refused;
        State s = readState();
        if (s.current != null && s.current.id.equals(hex)) return s;
        s.previous = s.current;
        s.current = ref;
        s.appVersion = appVersion;
        s.trial = true;
        return write(s);
    }

    /** Back to previous (the bundled ui when there is none or it can't be served any more). */
    public State revert() throws IOException {
        State s = readState();
        Ref prev = s.previous != null && refusal(s.previous) == null ? s.previous : null;
        s.current = prev;
        s.previous = null;
        s.appVersion = appVersion;
        s.trial = prev != null;
        return write(s);
    }

    /** current failed to load: serve the bundled ui and record why; previous stays for a later revert. */
    public State fail(String id, String reason) throws IOException {
        State s = readState();
        if (s.current != null && s.current.id.equals(id)) s.current = null;
        s.failureId = id;
        s.failureReason = reason;
        s.failureAt = Instant.now().toString();
        return write(s);
    }

    /** The active ui came up: its trial is over. */
    public State markReady() throws IOException {
        State s = readState();
        if (!s.trial) return s;
        s.trial = false;
        return write(s);
    }

    /**
     * The ui to serve at launch, or null for the bundled one. Falls back (recording why) when the previous
     * launch never confirmed the ui came up or its dir is unusable; an app update goes back to the
     * bundled ui without counting as a failure.
     */
    public Ref resolveAtLaunch() throws IOException {
        State s = readState();
        if (s.current == null) return null;
        if (s.appVersion != null && !s.appVersion.equals(appVersion)) {
            s.current = null;
            s.previous = null;
            write(s);
            return null;
        }
        if (s.trial) {
            fail(s.current.id, "it didn't come up before the app stopped");
            return null;
        }
        UiLayerException refused = refusal(s.current);
        if (refused != null) {
            fail(s.current.id, refused.getMessage());
            return null;
        }
        return s.current;
    }

    /** Removes every staged ui but current and previous, and staging leftovers. */
    public List<String> prune() {
        State s = readState();
        List<String> removed = new ArrayList<>();
        String[] names = root.list();
        if (names == null) return removed;
        for (String name : names) {
            boolean ui = name.matches("[0-9a-f]{64}");
            boolean tmp = name.matches("[0-9a-f]{64}\\.tmp-.*");
            if (!ui && !tmp) continue;
            if (ui && ((s.current != null && s.current.id.equals(name)) || (s.previous != null && s.previous.id.equals(name)))) continue;
            deleteTree(new File(root, name));
            removed.add(name);
        }
        return removed;
    }

    static String sha256(File f) throws IOException {
        MessageDigest md;
        try {
            md = MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
        try (InputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
        }
        StringBuilder sb = new StringBuilder();
        for (byte b : md.digest()) sb.append(String.format("%02x", b));
        return sb.toString();
    }

    static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.isDirectory() && !Files.isSymbolicLink(f.toPath()) ? f.listFiles() : null;
        if (kids != null) for (File k : kids) deleteTree(k);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }
}
