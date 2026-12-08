export type KV = [label: string, value: unknown];

/** Una solicitud/registro ya normalizado para imprimirse en el PDF. */
export interface PdfRecord {
  date: string;
  title: string;
  status?: string;
  amount?: string;
  lines: KV[];
}

/** Una sección de historial. Si `error` viene, no se pudo obtener y el PDF lo dice (no se omite en silencio). */
export interface PdfModule {
  title: string;
  records: PdfRecord[];
  error?: string;
}

export interface PdfSection {
  title: string;
  fields: KV[];
}

export interface EmployeeFilePdfData {
  generatedAt: Date;
  header: { name: string; employeeNumber: string; status: string; subtitle: string };
  profile: PdfSection[];
  modules: PdfModule[];
}
