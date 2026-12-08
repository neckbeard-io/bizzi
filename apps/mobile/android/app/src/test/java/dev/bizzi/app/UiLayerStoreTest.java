package dev.bizzi.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.List;
import java.util.zip.GZIPOutputStream;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class UiLayerStoreTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private static final byte[] BRIDGE = "/* bridge */".getBytes(StandardCharsets.UTF_8);
    private static final String VITE_HTML =
        "<!doctype html>\n<html lang=\"en\">\n  <head>\n    <meta charset=\"UTF-8\" />\n    <title>bizzi</title>\n" +
        "    <script src=\"./theme-init.js\"></script>\n    <script type=\"module\" crossorigin src=\"./assets/index-abc.js\"></script>\n" +
        "  </head>\n  <body><div id=\"root\"></div></body>\n</html>\n";
    private static final String TAG = "<script src=\"./native-bridge.js\" data-bizzi-native-bridge></script>";

    private File root;

    @Before
    public void setUp() throws IOException {
        root = new File(tmp.getRoot(), "ui");
    }

    private UiLayerStore store(int api, String version) {
        return new UiLayerStore(root, api, version);
    }

    // --- a tiny ustar writer ---------------------------------------------------------------------

    private static byte[] header(String name, int size, char type) {
        byte[] b = new byte[512];
        put(b, 0, name);
        put(b, 100, "0000644\0");
        put(b, 108, "0000000\0");
        put(b, 116, "0000000\0");
        put(b, 124, String.format("%011o", size) + "\0");
        put(b, 136, "00000000000\0");
        b[156] = (byte) type;
        put(b, 257, "ustar\0");
        put(b, 263, "00");
        Arrays.fill(b, 148, 156, (byte) 0x20);
        int sum = 0;
        for (byte x : b) sum += x & 0xff;
        put(b, 148, String.format("%06o", sum) + "\0 ");
        return b;
    }

    private static void put(byte[] b, int off, String s) {
        byte[] x = s.getBytes(StandardCharsets.UTF_8);
        System.arraycopy(x, 0, b, off, x.length);
    }

    /** entries: name, content (null: a directory) pairs. */
    private static byte[] tarGz(String... entries) throws IOException {
        ByteArrayOutputStream tar = new ByteArrayOutputStream();
        for (int i = 0; i < entries.length; i += 2) {
            String name = entries[i];
            String body = entries[i + 1];
            byte[] data = body == null ? new byte[0] : body.getBytes(StandardCharsets.UTF_8);
            tar.write(header(name, data.length, body == null ? '5' : '0'));
            tar.write(data);
            int pad = (512 - data.length % 512) % 512;
            tar.write(new byte[pad]);
        }
        tar.write(new byte[1024]);
        ByteArrayOutputStream gz = new ByteArrayOutputStream();
        try (GZIPOutputStream out = new GZIPOutputStream(gz)) {
            out.write(tar.toByteArray());
        }
        return gz.toByteArray();
    }

    private File layerFile(byte[] bytes) throws IOException {
        File f = tmp.newFile();
        Files.write(f.toPath(), bytes);
        return f;
    }

    private String[] layer(String salt) throws IOException {
        File f = layerFile(tarGz("./", null, "./index.html", VITE_HTML, "assets/index-abc.js", "x", "salt.txt", salt));
        return new String[] { UiLayerStore.sha256(f), f.getPath() };
    }

    // --- tests ---------------------------------------------------------------------------------------

    @Test
    public void injectorMatchesTheBuildStep() {
        String out = BridgeInjector.inject(VITE_HTML);
        assertTrue(out, out.contains("    " + TAG + "\n    <script src=\"./theme-init.js\"></script>"));
        assertEquals(VITE_HTML, out.replace(TAG + "\n    ", ""));
        assertEquals(out, BridgeInjector.inject(out));
        String noScript = "<html><head>\n  <title>x</title>\n</head></html>";
        assertTrue(BridgeInjector.inject(noScript).contains("  " + TAG + "\n</head>"));
    }

    @Test
    public void tarRefusesUnsafeEntries() throws IOException {
        for (String bad : new String[] { "../evil", "/etc/evil", "a/../../evil" }) {
            try {
                UiLayerTar.extractTarGz(new ByteArrayInputStream(tarGz(bad, "x")), new File(tmp.getRoot(), "out"));
                fail("extracted " + bad);
            } catch (IOException expected) {
                assertTrue(expected.getMessage().contains("path"));
            }
        }
        assertFalse(new File(tmp.getRoot(), "evil").exists());
    }

    @Test
    public void stageChecksTheHashAndAddsTheBridge() throws Exception {
        UiLayerStore s = store(1, "1/0.2.1");
        String[] a = layer("a");
        UiLayerStore.Ref ref = s.stage("sha256:" + a[0], new File(a[1]), 1, BRIDGE);
        assertEquals(a[0], ref.id);
        File dir = s.dirOf(a[0]);
        assertTrue(new String(Files.readAllBytes(new File(dir, "index.html").toPath()), StandardCharsets.UTF_8).contains(TAG));
        assertEquals("/* bridge */", new String(Files.readAllBytes(new File(dir, "native-bridge.js").toPath()), StandardCharsets.UTF_8));
        assertNotNull(s.staged(a[0]));

        String[] b = layer("b");
        try {
            s.stage(a[0].replace('a', 'c').replace('0', '1'), new File(b[1]), 1, BRIDGE);
            fail("hash mismatch accepted");
        } catch (UiLayerStore.UiLayerException e) {
            assertEquals("hash-mismatch", e.code);
        }

        File noIndex = layerFile(tarGz("assets/x.js", "1"));
        try {
            s.stage(UiLayerStore.sha256(noIndex), noIndex, 1, BRIDGE);
            fail("no index.html accepted");
        } catch (UiLayerStore.UiLayerException e) {
            assertEquals("invalid-layer", e.code);
        }
        for (String n : root.list()) assertFalse(n, n.contains(".tmp-"));
    }

    @Test
    public void activateRevertAndShellApiGate() throws Exception {
        UiLayerStore s = store(2, "1/0.2.1");
        String[] a = layer("a"), b = layer("b"), c = layer("c");
        s.stage(a[0], new File(a[1]), 1, BRIDGE);
        s.stage(b[0], new File(b[1]), 2, BRIDGE);
        s.stage(c[0], new File(c[1]), 3, BRIDGE);
        assertNull(s.resolveAtLaunch());

        UiLayerStore.State st = s.activate(a[0]);
        assertEquals(a[0], st.current.id);
        assertTrue(st.trial);
        s.markReady();
        st = s.activate(b[0]);
        assertEquals(b[0], st.current.id);
        assertEquals(a[0], st.previous.id);
        try {
            s.activate(c[0]);
            fail("activated a ui that needs a newer app");
        } catch (UiLayerStore.UiLayerException e) {
            assertEquals("needs-shell", e.code);
        }
        assertEquals(b[0], s.readState().current.id);

        st = s.revert();
        assertEquals(a[0], st.current.id);
        assertNull(st.previous);
        st = s.revert();
        assertNull(st.current);
    }

    @Test
    public void launchFallsBackWhenTheTrialNeverEnded() throws Exception {
        UiLayerStore s = store(1, "1/0.2.1");
        String[] a = layer("a");
        s.stage(a[0], new File(a[1]), 1, BRIDGE);
        s.activate(a[0]);
        // The app stopped before the page reported ready.
        assertNull(s.resolveAtLaunch());
        UiLayerStore.State st = s.readState();
        assertNull(st.current);
        assertEquals(a[0], st.failureId);

        s.activate(a[0]);
        s.markReady();
        assertEquals(a[0], s.resolveAtLaunch().id);
    }

    @Test
    public void launchFallsBackForAMissingDirAndAfterAnAppUpdate() throws Exception {
        UiLayerStore s = store(1, "1/0.2.1");
        String[] a = layer("a");
        s.stage(a[0], new File(a[1]), 1, BRIDGE);
        s.activate(a[0]);
        s.markReady();
        assertNull(store(1, "2/0.2.2").resolveAtLaunch());
        assertNull(s.readState().current);
        assertNull("an app update is not a failure", s.readState().failureId);

        s.activate(a[0]);
        s.markReady();
        assertTrue(new File(s.dirOf(a[0]), "index.html").delete());
        assertNull(s.resolveAtLaunch());
        assertEquals(a[0], s.readState().failureId);
    }

    @Test
    public void pruneKeepsCurrentAndPrevious() throws Exception {
        UiLayerStore s = store(1, "1/0.2.1");
        String[] a = layer("a"), b = layer("b"), c = layer("c");
        for (String[] l : new String[][] { a, b, c }) s.stage(l[0], new File(l[1]), 1, BRIDGE);
        s.activate(a[0]);
        s.activate(b[0]);
        assertTrue(new File(root, c[0] + ".tmp-1").mkdirs());
        List<String> removed = s.prune();
        assertEquals(2, removed.size());
        assertTrue(removed.contains(c[0]));
        assertTrue(s.dirOf(a[0]).isDirectory() && s.dirOf(b[0]).isDirectory());
        assertTrue(new File(root, UiLayerStore.STATE_FILE).isFile());
    }

    @Test
    public void normalizeId() {
        String hex = new String(new char[64]).replace('\0', 'a');
        assertEquals(hex, UiLayerStore.normalizeId("sha256:" + hex));
        assertEquals(hex, UiLayerStore.normalizeId(hex));
        assertNull(UiLayerStore.normalizeId("../x"));
        assertNull(UiLayerStore.normalizeId(null));
    }
}
