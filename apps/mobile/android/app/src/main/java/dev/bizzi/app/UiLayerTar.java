package dev.bizzi.app;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.zip.GZIPInputStream;

/**
 * Extracts a ui layer: a gzipped tar of packages/ui/dist's contents (docs/fleet-updates.md §3). Same rules as
 * the desktop's apps/desktop/src/ui-layer/tar.ts: ustar with PAX or GNU long names, a leading "./" dropped,
 * directories created, and anything that could write outside the target (absolute paths, "..", links,
 * devices) refused. Plain Java, so it runs in JVM unit tests.
 */
public final class UiLayerTar {

    public static final long MAX_UNPACKED_BYTES = 512L * 1024 * 1024;
    public static final int MAX_ENTRIES = 50_000;

    private UiLayerTar() {}

    /** Unpacks the .tar.gz stream into dir (created if needed); returns the number of files. */
    public static int extractTarGz(InputStream gz, File dir) throws IOException {
        try (InputStream in = new GZIPInputStream(gz, 64 * 1024)) {
            return extractTar(in, dir);
        }
    }

    public static int extractTar(InputStream in, File dir) throws IOException {
        File root = dir.getCanonicalFile();
        if (!root.isDirectory() && !root.mkdirs()) throw new IOException("ui layer: can't create " + root);
        byte[] h = new byte[512];
        long total = 0;
        int files = 0;
        int entries = 0;
        String paxPath = null;
        String longName = null;
        while (true) {
            if (!readFully(in, h)) break;
            if (allZero(h)) break;
            if (!checksumOk(h)) throw new IOException("ui layer: bad tar header checksum");
            long size = octal(h, 124, 12);
            char type = (char) h[156];
            if (++entries > MAX_ENTRIES) throw new IOException("ui layer: too many tar entries");
            if (size < 0 || total + size > MAX_UNPACKED_BYTES) throw new IOException("ui layer: too large");
            if (type == 'x' || type == 'g' || type == 'L') {
                byte[] data = readData(in, size);
                if (type == 'x') paxPath = paxRecord(data, "path");
                if (type == 'L') longName = trimNul(new String(data, StandardCharsets.UTF_8));
                continue;
            }
            String name = paxPath != null ? paxPath : longName != null ? longName : headerName(h);
            paxPath = null;
            longName = null;
            String rel = safeRelative(name);
            if (type == '5') {
                skip(in, size);
                if (!rel.isEmpty()) mkdirs(inside(root, rel));
                continue;
            }
            if (type != '0' && type != '\0' && type != '7') {
                throw new IOException("ui layer: unsupported tar entry type '" + type + "' for " + name);
            }
            if (rel.isEmpty()) throw new IOException("ui layer: tar file entry with an empty path");
            File f = inside(root, rel);
            mkdirs(f.getParentFile());
            try (OutputStream out = new FileOutputStream(f)) {
                copy(in, out, size);
            }
            skip(in, padding(size));
            total += size;
            files++;
        }
        return files;
    }

    /** name as a safe relative posix path ("" for the archive root); throws for anything unsafe. */
    static String safeRelative(String name) throws IOException {
        String p = name.replace('\\', '/');
        while (p.startsWith("./")) p = p.substring(2);
        while (p.endsWith("/")) p = p.substring(0, p.length() - 1);
        if (p.isEmpty() || p.equals(".")) return "";
        if (p.startsWith("/") || p.matches("^[A-Za-z]:.*")) throw new IOException("ui layer: absolute path in tar: " + name);
        for (String s : p.split("/", -1)) {
            if (s.isEmpty() || s.equals(".") || s.equals("..")) throw new IOException("ui layer: unsafe path in tar: " + name);
        }
        return p;
    }

    private static File inside(File root, String rel) throws IOException {
        File f = new File(root, rel).getCanonicalFile();
        String r = root.getPath();
        if (!f.getPath().equals(r) && !f.getPath().startsWith(r + File.separator)) {
            throw new IOException("ui layer: path escapes the target: " + rel);
        }
        return f;
    }

    private static void mkdirs(File d) throws IOException {
        if (d != null && !d.isDirectory() && !d.mkdirs()) throw new IOException("ui layer: can't create " + d);
    }

    private static String headerName(byte[] h) {
        String name = cstr(h, 0, 100);
        String magic = cstr(h, 257, 6);
        String prefix = magic.startsWith("ustar") ? cstr(h, 345, 155) : "";
        return prefix.isEmpty() ? name : prefix + "/" + name;
    }

    private static String cstr(byte[] b, int start, int len) {
        int end = start;
        while (end < start + len && b[end] != 0) end++;
        return new String(b, start, end - start, StandardCharsets.UTF_8);
    }

    private static String trimNul(String s) {
        int z = s.indexOf('\0');
        return z == -1 ? s : s.substring(0, z);
    }

    private static long octal(byte[] b, int start, int len) throws IOException {
        String s = cstr(b, start, len).trim();
        if (s.isEmpty()) return 0;
        if (!s.matches("[0-7]+")) throw new IOException("ui layer: bad number in tar header");
        return Long.parseLong(s, 8);
    }

    private static boolean checksumOk(byte[] h) throws IOException {
        long want = octal(h, 148, 8);
        long sum = 0;
        for (int i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 0x20 : (h[i] & 0xff);
        return sum == want;
    }

    private static String paxRecord(byte[] data, String key) {
        int i = 0;
        while (i < data.length) {
            int space = i;
            while (space < data.length && data[space] != ' ') space++;
            if (space >= data.length) break;
            int len;
            try {
                len = Integer.parseInt(new String(data, i, space - i, StandardCharsets.US_ASCII));
            } catch (NumberFormatException e) {
                break;
            }
            if (len <= 0 || i + len > data.length) break;
            String rec = new String(data, space + 1, i + len - space - 2, StandardCharsets.UTF_8);
            int eq = rec.indexOf('=');
            if (eq > 0 && rec.substring(0, eq).equals(key)) return rec.substring(eq + 1);
            i += len;
        }
        return null;
    }

    private static boolean allZero(byte[] b) {
        for (byte x : b) if (x != 0) return false;
        return true;
    }

    private static long padding(long size) {
        long rem = size % 512;
        return rem == 0 ? 0 : 512 - rem;
    }

    private static boolean readFully(InputStream in, byte[] buf) throws IOException {
        int off = 0;
        while (off < buf.length) {
            int n = in.read(buf, off, buf.length - off);
            if (n < 0) {
                if (off == 0) return false;
                throw new IOException("ui layer: truncated tar");
            }
            off += n;
        }
        return true;
    }

    private static byte[] readData(InputStream in, long size) throws IOException {
        if (size > 1024 * 1024) throw new IOException("ui layer: tar header too large");
        ByteArrayOutputStream out = new ByteArrayOutputStream((int) size);
        copy(in, out, size);
        skip(in, padding(size));
        return out.toByteArray();
    }

    private static void copy(InputStream in, OutputStream out, long size) throws IOException {
        byte[] buf = new byte[64 * 1024];
        long left = size;
        while (left > 0) {
            int n = in.read(buf, 0, (int) Math.min(buf.length, left));
            if (n < 0) throw new IOException("ui layer: truncated tar");
            out.write(buf, 0, n);
            left -= n;
        }
    }

    private static void skip(InputStream in, long n) throws IOException {
        byte[] buf = new byte[512];
        long left = n;
        while (left > 0) {
            int r = in.read(buf, 0, (int) Math.min(buf.length, left));
            if (r < 0) throw new IOException("ui layer: truncated tar");
            left -= r;
        }
    }
}
