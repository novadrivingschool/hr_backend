import { BadRequestException, Controller, Get, Logger, Param, Query, Res } from '@nestjs/common';
import { Response } from 'express';
import { EmployeeFileService } from './employee-file.service';

const EMPLOYEE_NUMBER_RE = /^[A-Za-z0-9_-]{1,50}$/;

@Controller('employee-file')
export class EmployeeFileController {
  private readonly logger = new Logger(EmployeeFileController.name);

  constructor(private readonly service: EmployeeFileService) {}

  /**
   * GET /employee-file/:employeeNumber/pdf?actor=<employee_number de quien descarga>&docs=<archivos que aplican, separados por coma>
   * Devuelve el expediente completo (ficha sin Rates + historial de todos los módulos) como PDF.
   * `docs`: archivos de documentos/políticas que aplican al empleado (reglas por empresa/puesto/categoría viven en el
   * frontend); se filtran contra el catálogo. Sin `docs` se listan todos.
   * `actor` solo se registra en el log (hr_backend no tiene sesión propia, igual que el resto de módulos).
   */
  @Get(':employeeNumber/pdf')
  async pdf(
    @Param('employeeNumber') employeeNumber: string,
    @Query('actor') actor: string | undefined,
    @Query('docs') docs: string | undefined,
    @Res() res: Response,
  ) {
    if (!EMPLOYEE_NUMBER_RE.test(employeeNumber)) throw new BadRequestException('Invalid employee number.');

    const { buffer, filename } = await this.service.buildPdf(employeeNumber, docs === undefined ? undefined : docs.split(',').map((d) => d.trim()).filter(Boolean));
    this.logger.log(`[pdf] employee=${employeeNumber} actor=${String(actor ?? 'unknown').slice(0, 50)} bytes=${buffer.length}`);

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'no-store',
    });
    res.end(buffer);
  }

  /**
   * GET /employee-file/:employeeNumber/documents-zip?files=a.pdf,b.pdf&actor=...
   * ZIP con los documentos cargados (solo grupo Documents) llamado como el empleado.
   */
  @Get(':employeeNumber/documents-zip')
  async documentsZip(
    @Param('employeeNumber') employeeNumber: string,
    @Query('files') files: string | undefined,
    @Query('actor') actor: string | undefined,
    @Res() res: Response,
  ) {
    if (!EMPLOYEE_NUMBER_RE.test(employeeNumber)) throw new BadRequestException('Invalid employee number.');
    const list = (files ?? '').split(',').map((f) => f.trim()).filter(Boolean);
    if (!list.length) throw new BadRequestException('No documents requested.');

    const { buffer, filename } = await this.service.buildDocumentsZip(employeeNumber, list);
    this.logger.log(`[zip] employee=${employeeNumber} actor=${String(actor ?? 'unknown').slice(0, 50)} bytes=${buffer.length}`);

    const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'no-store',
    });
    res.end(buffer);
  }
}
