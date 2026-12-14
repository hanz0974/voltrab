import type { jsPDF as JsPdfDocument } from 'jspdf';
import type { CellInput, RowInput } from 'jspdf-autotable';
import { supabase } from './supabase';
import { getBiayaUmumKoef } from './biayaUmumSetting';
import type { Floor } from '../types';
import type { RabReport } from './useProjectStorage';

/** Data proyek yang dibutuhkan untuk membuat PDF RAB. */
export interface RabPdfInput {
  projectName: string;
  client?: string | null;
  location?: string | null;
  date?: string | null;
  floors: Floor[];
}

interface AhspDetailRow {
  component_id: string;
  jenis: string;
  uraian: string;
  satuan: string;
  koefisien: number | string;
  harga_satuan: number | string;
  jumlah_harga: number | string;
}

interface ComponentTotal {
  componentId: string;
  name: string;
  category: string;
  unit: string;
  price: number;
  quantity: number;
  subtotal: number;
}

const AHSP_GROUPS = [
  { key: 'A', label: 'A. Tenaga Kerja', short: 'Tenaga Kerja' },
  { key: 'B', label: 'B. Bahan', short: 'Bahan' },
  { key: 'C', label: 'C. Peralatan', short: 'Peralatan' },
] as const;

const MARGIN_X = 14;
const MARGIN_TOP = 16;
const MARGIN_BOTTOM = 18;
const BLACK: [number, number, number] = [0, 0, 0];
const WHITE: [number, number, number] = [255, 255, 255];

/** Angka rupiah tanpa "Rp", pemisah ribuan titik, dibulatkan ke rupiah terdekat. */
const rupiah = (value: number) => Math.round(value).toLocaleString('id-ID');
const decimal = (value: number) => value.toLocaleString('id-ID', { maximumFractionDigits: 4 });

const SATUAN = ['', 'satu', 'dua', 'tiga', 'empat', 'lima', 'enam', 'tujuh', 'delapan', 'sembilan', 'sepuluh', 'sebelas'];

/** Mengubah angka bulat menjadi kalimat terbilang bahasa Indonesia. */
export function terbilang(value: number): string {
  const n = Math.floor(Math.abs(value));
  if (n === 0) return 'nol';
  if (n < 12) return SATUAN[n];
  if (n < 20) return `${terbilang(n - 10)} belas`;
  if (n < 100) return `${terbilang(Math.floor(n / 10))} puluh${n % 10 ? ` ${terbilang(n % 10)}` : ''}`;
  if (n < 200) return `seratus${n - 100 ? ` ${terbilang(n - 100)}` : ''}`;
  if (n < 1000) return `${terbilang(Math.floor(n / 100))} ratus${n % 100 ? ` ${terbilang(n % 100)}` : ''}`;
  if (n < 2000) return `seribu${n - 1000 ? ` ${terbilang(n - 1000)}` : ''}`;
  const scales: [number, string][] = [[1e12, 'triliun'], [1e9, 'miliar'], [1e6, 'juta'], [1e3, 'ribu']];
  for (const [scale, word] of scales) {
    if (n >= scale) {
      const rest = n % scale;
      return `${terbilang(Math.floor(n / scale))} ${word}${rest ? ` ${terbilang(rest)}` : ''}`;
    }
  }
  return String(n);
}

/** Tanggal proyek (YYYY-MM-DD) ke format "18 Oktober 2026"; kosong memakai tanggal hari ini. */
const formatTanggal = (value?: string | null) => {
  const match = value?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const date = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : new Date();
  return date.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
};

const fileName = (projectName: string) => `RAB-${(projectName || 'Project Tanpa Nama')
  .replace(/[^a-zA-Z0-9-_]+/g, '_')
  .replace(/_+/g, '_')
  .replace(/^_|_$/g, '')}.pdf`;

const groupKey = (jenis: string) => jenis.trim().charAt(0).toUpperCase();

/** Font bawaan PDF tidak menggambar angka pangkat (mis. mm²), jadi ditulis biasa (mm2). */
const plain = (text: string | null | undefined) => (text ?? '').replace(/²/g, '2').replace(/³/g, '3');

/**
 * Membuat dan mengunduh PDF RAB hitam putih: rekapitulasi, rincian per lantai dan ruangan,
 * daftar komponen, serta rincian AHSP tiap komponen. Library PDF dimuat hanya saat dipakai.
 */
export async function downloadRabPdf(input: RabPdfInput): Promise<void> {
  const floors = (input.floors ?? []).map((floor) => ({
    ...floor,
    rooms: (floor.rooms ?? []).filter((room) => (room.parts ?? []).length > 0),
  })).filter((floor) => floor.rooms.length > 0);

  const componentMap = new Map<string, ComponentTotal>();
  floors.forEach((floor) => floor.rooms.forEach((room) => room.parts.forEach((part) => {
    const key = part.componentId || `${part.name}-${part.unit}-${part.price}`;
    const current = componentMap.get(key) ?? { componentId: part.componentId, name: part.name, category: part.category, unit: part.unit, price: part.price, quantity: 0, subtotal: 0 };
    current.quantity += part.quantity;
    current.subtotal += part.quantity * part.price;
    componentMap.set(key, current);
  })));
  const components = [...componentMap.values()];
  const componentIds = [...new Set(components.map((component) => component.componentId).filter(Boolean))];

  const [{ jsPDF }, { autoTable }, detailResult, biayaUmumKoef] = await Promise.all([
    import('jspdf'),
    import('jspdf-autotable'),
    componentIds.length
      ? supabase.from('component_detail_view').select('component_id, jenis, uraian, satuan, koefisien, harga_satuan, jumlah_harga').in('component_id', componentIds).order('created_at', { ascending: true })
      : Promise.resolve({ data: [], error: null }),
    getBiayaUmumKoef(),
  ]);
  if (detailResult.error) throw new Error(`Detail AHSP gagal dimuat: ${detailResult.error.message}`);
  const details = (detailResult.data ?? []) as AhspDetailRow[];

  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const contentWidth = pageWidth - MARGIN_X * 2;
  doc.setTextColor(0, 0, 0);
  doc.setDrawColor(0, 0, 0);

  const lastY = () => (doc as JsPdfDocument & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? MARGIN_TOP;

  const kop = (title: string) => {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(14);
    doc.text(title, pageWidth / 2, MARGIN_TOP + 4, { align: 'center' });
    doc.setFontSize(11);
    doc.text('PEKERJAAN INSTALASI LISTRIK', pageWidth / 2, MARGIN_TOP + 10, { align: 'center' });
    doc.setLineWidth(0.6);
    doc.line(MARGIN_X, MARGIN_TOP + 13, pageWidth - MARGIN_X, MARGIN_TOP + 13);
    return MARGIN_TOP + 19;
  };

  const heading = (text: string, y: number) => {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10.5);
    doc.text(text, MARGIN_X, y);
    return y + 3;
  };

  /** Pindah halaman bila sisa ruang tidak cukup untuk judul bagian dan beberapa baris pertama. */
  const ensureSpace = (y: number, needed: number) => {
    if (y + needed <= pageHeight - MARGIN_BOTTOM) return y;
    doc.addPage();
    return MARGIN_TOP + 4;
  };

  const table = (startY: number, head: RowInput[], body: RowInput[], columnStyles: Record<number, object>, extra: object = {}) => {
    autoTable(doc, {
      startY,
      head,
      body,
      theme: 'grid',
      margin: { left: MARGIN_X, right: MARGIN_X, top: MARGIN_TOP, bottom: MARGIN_BOTTOM },
      styles: { font: 'helvetica', fontSize: 8.5, textColor: BLACK, lineColor: BLACK, lineWidth: 0.2, cellPadding: 1.4, fillColor: WHITE, valign: 'top' },
      headStyles: { fontStyle: 'bold', halign: 'center', valign: 'middle', fillColor: WHITE, textColor: BLACK },
      columnStyles,
      rowPageBreak: 'avoid',
      ...extra,
    });
    return lastY();
  };

  const bold = (content: string, styles: object = {}): CellInput => ({ content, styles: { fontStyle: 'bold', ...styles } });
  const italic = (content: string, styles: object = {}): CellInput => ({ content, styles: { fontStyle: 'italic', ...styles } });

  const grandTotal = components.reduce((sum, component) => sum + component.subtotal, 0);
  const rounded = Math.floor(grandTotal / 1000) * 1000;
  const totalQty = components.reduce((sum, component) => sum + component.quantity, 0);
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const floorLetter = (index: number) => letters[index] ?? String(index + 1);
  const floorTotals = floors.map((floor) => floor.rooms.reduce((sum, room) => sum + room.parts.reduce((s, part) => s + part.quantity * part.price, 0), 0));

  // ---------------- Halaman 1: Rekapitulasi ----------------
  let y = kop('REKAPITULASI RENCANA ANGGARAN BIAYA (RAB)');
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  [
    ['Nama Proyek', input.projectName?.trim() || 'Project Tanpa Nama'],
    ['Pemilik / Klien', input.client?.trim() || '-'],
    ['Lokasi', input.location?.trim() || '-'],
    ['Tanggal', formatTanggal(input.date)],
  ].forEach(([label, value]) => {
    doc.text(label, MARGIN_X + 1, y);
    doc.text(':', MARGIN_X + 36, y);
    const lines = doc.splitTextToSize(value, contentWidth - 40);
    doc.text(lines, MARGIN_X + 39, y);
    y += 5 * Math.max(1, lines.length);
  });

  y = heading('I. REKAPITULASI', y + 4);
  y = table(y, [['No', 'Uraian Pekerjaan', 'Jumlah Harga (Rp)']], [
    ...floors.map((floor, index) => [{ content: floorLetter(index), styles: { halign: 'center' } }, floor.name, { content: rupiah(floorTotals[index]), styles: { halign: 'right' } }] as RowInput),
    ['', bold('JUMLAH TOTAL', { halign: 'right' }), bold(rupiah(grandTotal), { halign: 'right' })],
    ['', bold('DIBULATKAN', { halign: 'right' }), bold(rupiah(rounded), { halign: 'right' })],
    [{ content: `Terbilang: ${terbilang(rounded).replace(/^./, (c) => c.toUpperCase())} rupiah`, colSpan: 3, styles: { fontStyle: 'bolditalic' } }],
  ], { 0: { cellWidth: 14 }, 2: { cellWidth: 50 } }, { styles: { font: 'helvetica', fontSize: 9.5, textColor: BLACK, lineColor: BLACK, lineWidth: 0.2, cellPadding: 1.8, fillColor: WHITE } });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  const koefLabel = `${(biayaUmumKoef * 100).toLocaleString('id-ID', { maximumFractionDigits: 2 })}%`;
  doc.text(`Harga satuan sudah termasuk biaya umum dan keuntungan ${koefLabel} sesuai analisa harga satuan pekerjaan (AHSP).`, MARGIN_X, y + 5);

  y = ensureSpace(y + 14, 40);
  const signX = pageWidth - MARGIN_X - 40;
  doc.setFontSize(10);
  doc.text(`.................., ${formatTanggal(input.date)}`, signX, y, { align: 'center' });
  doc.text('Dibuat oleh,', signX, y + 5, { align: 'center' });
  doc.setFont('helvetica', 'bold');
  doc.text('(..............................)', signX, y + 30, { align: 'center' });

  // ---------------- Rincian RAB per lantai dan ruangan ----------------
  doc.addPage();
  y = heading('II. RINCIAN RAB PER LANTAI DAN RUANGAN', kop('RENCANA ANGGARAN BIAYA (RAB)'));
  const detailBody: RowInput[] = [];
  floors.forEach((floor, floorIndex) => {
    const letter = floorLetter(floorIndex);
    detailBody.push([bold(letter, { halign: 'center' }), { ...(bold(floor.name.toUpperCase()) as object), colSpan: 5 }] as RowInput);
    floor.rooms.forEach((room, roomIndex) => {
      detailBody.push([bold(String(roomIndex + 1), { halign: 'center' }), { ...(bold(room.name) as object), colSpan: 5 }] as RowInput);
      let roomTotal = 0;
      room.parts.forEach((part) => {
        const amount = part.quantity * part.price;
        roomTotal += amount;
        detailBody.push(['', { content: plain(part.name), styles: { cellPadding: { left: 4, right: 1.4, top: 1.4, bottom: 1.4 } } }, { content: decimal(part.quantity), styles: { halign: 'center' } }, { content: plain(part.unit), styles: { halign: 'center' } }, { content: rupiah(part.price), styles: { halign: 'right' } }, { content: rupiah(amount), styles: { halign: 'right' } }]);
      });
      detailBody.push(['', { ...(italic(`Jumlah ${room.name}`, { halign: 'right' }) as object), colSpan: 4 }, italic(rupiah(roomTotal), { halign: 'right' })] as RowInput);
    });
    detailBody.push(['', { ...(bold(`JUMLAH ${letter}. ${floor.name.toUpperCase()}`, { halign: 'right' }) as object), colSpan: 4 }, bold(rupiah(floorTotals[floorIndex]), { halign: 'right' })] as RowInput);
  });
  detailBody.push(['', { ...(bold('JUMLAH TOTAL', { halign: 'right' }) as object), colSpan: 4 }, bold(rupiah(grandTotal), { halign: 'right' })] as RowInput);
  y = table(y, [['No', 'Uraian Pekerjaan', 'Volume', 'Satuan', 'Harga Satuan (Rp)', 'Jumlah Harga (Rp)']], detailBody,
    { 0: { cellWidth: 12 }, 2: { cellWidth: 16 }, 3: { cellWidth: 16 }, 4: { cellWidth: 29 }, 5: { cellWidth: 31 } });

  // ---------------- Daftar komponen terpasang ----------------
  y = heading('III. DAFTAR KOMPONEN TERPASANG', ensureSpace(y + 9, 30));
  y = table(y, [['No', 'Komponen', 'Kategori', 'Volume', 'Satuan', 'Harga Satuan (Rp)', 'Jumlah Harga (Rp)']], [
    ...components.map((component, index) => [
      { content: String(index + 1), styles: { halign: 'center' } }, plain(component.name), component.category,
      { content: decimal(component.quantity), styles: { halign: 'center' } }, { content: plain(component.unit), styles: { halign: 'center' } },
      { content: rupiah(component.price), styles: { halign: 'right' } }, { content: rupiah(component.subtotal), styles: { halign: 'right' } },
    ] as RowInput),
    ['', { ...(bold('JUMLAH', { halign: 'right' }) as object), colSpan: 2 }, bold(decimal(totalQty), { halign: 'center' }), '', '', bold(rupiah(grandTotal), { halign: 'right' })] as RowInput,
  ], { 0: { cellWidth: 10 }, 2: { cellWidth: 30 }, 3: { cellWidth: 15 }, 4: { cellWidth: 15 }, 5: { cellWidth: 27 }, 6: { cellWidth: 29 } });

  // ---------------- Rincian komponen (AHSP) ----------------
  doc.addPage();
  y = heading('IV. RINCIAN KOMPONEN (AHSP)', kop('ANALISA HARGA SATUAN PEKERJAAN (AHSP)'));
  components.forEach((component, componentIndex) => {
    const rows = details.filter((detail) => detail.component_id === component.componentId);
    const body: RowInput[] = [];
    if (!rows.length) {
      body.push(['', { content: 'Rincian AHSP belum tersedia untuk komponen ini.', colSpan: 5, styles: { fontStyle: 'italic' } }] as RowInput);
    } else {
      let no = 1;
      let total = 0;
      AHSP_GROUPS.forEach((group) => {
        const groupRows = rows.filter((row) => groupKey(row.jenis) === group.key);
        let subtotal = 0;
        body.push(['', { ...(bold(group.label) as object), colSpan: 5 }] as RowInput);
        if (!groupRows.length) body.push(['', { content: '-', colSpan: 5, styles: { cellPadding: { left: 4, right: 1.4, top: 1.4, bottom: 1.4 } } }] as RowInput);
        groupRows.forEach((row) => {
          const amount = Number(row.koefisien) * Number(row.harga_satuan);
          subtotal += amount;
          body.push([
            { content: String(no++), styles: { halign: 'center' } },
            { content: plain(row.uraian), styles: { cellPadding: { left: 4, right: 1.4, top: 1.4, bottom: 1.4 } } },
            { content: plain(row.satuan), styles: { halign: 'center' } },
            { content: decimal(Number(row.koefisien)), styles: { halign: 'center' } },
            { content: rupiah(Number(row.harga_satuan)), styles: { halign: 'right' } },
            { content: rupiah(amount), styles: { halign: 'right' } },
          ]);
        });
        total += subtotal;
        body.push(['', { ...(italic(`Jumlah ${group.short}`, { halign: 'right' }) as object), colSpan: 4 }, italic(rupiah(subtotal), { halign: 'right' })] as RowInput);
      });
      const overhead = total * biayaUmumKoef;
      body.push([italic('D', { halign: 'center' }), { ...(italic('Jumlah (A + B + C)') as object), colSpan: 4 }, italic(rupiah(total), { halign: 'right' })] as RowInput);
      body.push([italic('E', { halign: 'center' }), { ...(italic(`Biaya Umum dan Keuntungan (${koefLabel} × D)`) as object), colSpan: 4 }, italic(rupiah(overhead), { halign: 'right' })] as RowInput);
      body.push([bold('F', { halign: 'center' }), { ...(bold('Harga Satuan Pekerjaan (D + E)') as object), colSpan: 4 }, bold(rupiah(total + overhead), { halign: 'right' })] as RowInput);
    }
    const startY = componentIndex === 0 ? y : lastY() + 8;
    table(startY, [
      [{ content: plain(`${componentIndex + 1}. ${component.name} (per 1 ${component.unit})`), colSpan: 6, styles: { halign: 'left', lineWidth: 0, fontSize: 9.5 } }],
      ['No', 'Uraian', 'Satuan', 'Koefisien', 'Harga Satuan (Rp)', 'Jumlah Harga (Rp)'],
    ], body, { 0: { cellWidth: 11 }, 2: { cellWidth: 17 }, 3: { cellWidth: 20 }, 4: { cellWidth: 30 }, 5: { cellWidth: 31 } }, { pageBreak: 'avoid' });
  });

  // ---------------- Footer setiap halaman ----------------
  const pageCount = doc.getNumberOfPages();
  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    const footerY = pageHeight - 9;
    doc.text(`VoltRAB - ${input.projectName?.trim() || 'Project Tanpa Nama'}`, MARGIN_X, footerY);
    doc.text(`Halaman ${page} dari ${pageCount}`, pageWidth - MARGIN_X, footerY, { align: 'right' });
  }

  doc.save(fileName(input.projectName));
}

/** Membuat PDF dari laporan RAB yang tersimpan (halaman Laporan dan panel samping Laporan). */
export async function downloadRabReportPdf(report: RabReport): Promise<void> {
  const floors = ((report.report_data as { floors?: Floor[] })?.floors ?? []);
  await downloadRabPdf({
    projectName: report.project_name,
    client: report.client,
    location: report.location,
    date: report.project_date,
    floors,
  });
}
