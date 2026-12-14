import * as dotenv from 'dotenv';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TimeOffRequestModule } from './time_off_request/time_off_request.module';
import { TimeOffV2Module } from './time_off_v2/time_off_v2.module'; // [2026-11-19 | Javier] flujo nuevo del TOR
import { ActivityRequestModule } from './activity_request/activity_request.module';
import { EmployeesModule } from './employees/employees.module';
import { DepartmentsModule } from './departments/departments.module';
import { EmployeeScheduleModule } from './employee_schedule/employee_schedule.module';
import { FixedScheduleModule } from './fixed_schedule/fixed_schedule.module';
import { ScheduleEventModule } from './schedule_event/schedule_event.module';
import { LogbookModule } from './logbook/logbook.module';
import { CompanyModule } from './company/company.module';
import { TypeOfScheduleModule } from './type_of_schedule/type_of_schedule.module';
import { PositionModule } from './position/position.module';
import { GenderModule } from './gender/gender.module';
import { WorkerCategoryModule } from './worker_category/worker_category.module';
import { EthnicityModule } from './ethnicity/ethnicity.module';
import { MaritalStatusModule } from './marital_status/marital_status.module';
import { TypeOfJobModule } from './type_of_job/type_of_job.module';
import { RaceModule } from './race/race.module';
import { TypeOfStaffModule } from './type_of_staff/type_of_staff.module';
import { OfficeSuppliesModule } from './office_supplies/office_supplies.module';
import { FacilitiesModule } from './facilities/facilities.module';
import { Facility } from './facilities/entities/facility.entity';
import { ChecklistModule } from './checklist/checklist.module';
import { ICareModule } from './i-care/i-care.module';
import { AgreementModule } from './agreement/agreement.module';
import { Review360Module } from './review-360/review-360.module';
import { EmployeeFileModule } from './employee-file/employee-file.module';
import { DisciplinaryRecordModule } from './disciplinary-record/disciplinary-record.module';
import { PettyCashEcuadorModule } from './petty-cash-ecuador/petty-cash-ecuador.module';
import { EmployeesV2Module } from './employees/employees-v2.module';
import { ICareReasonsModule } from './i_care_reasons/i_care_reasons.module';
import { EmployeeAccountingModule } from './employee-accounting/employee-accounting.module';
import { PayrollModule } from './payroll/payroll.module';
import { HolidaysModule } from './holidays/holidays.module';
import { InstructorServicesModule } from './instructor_services/instructor_services.module';
import { InstructorRestrictionsModule } from './instructor_restrictions/instructor_restrictions.module';
import { InstructorVehiclePickupDropoffModule } from './instructor_vehicle_pickup_dropoff/instructor_vehicle_pickup_dropoff.module';
import { HappyFormModule } from './happy_form/happy_form.module';
import { TimesheetRecordsModule } from './timesheet-records/timesheet-records.module';
import { InventoryModule } from './inventory/inventory.module';
import { BankDepositsModule } from './bank-deposits/bank-deposits.module';
import { InstructorPayrollModule } from './instructor-payroll/instructor-payroll.module';
import { TeacherPayrollModule } from './teacher-payroll/teacher-payroll.module';
import { AssignmentPayrollModule } from './assignment-payroll/assignment-payroll.module';
import { NoShowPayrollModule } from './no-show-payroll/no-show-payroll.module';
import { AssignmentRateTypesModule } from './assignment-rate-types/assignment-rate-types.module';
import { IpSummaryModule } from './ip-summary/ip-summary.module';
import { HrsAutorizadasModule } from './hrs-autorizadas/hrs-autorizadas.module';
import { PayrollProcessedModule } from './payroll-processed/payroll-processed.module';
import { AbsenceModule } from './absence/absence.module';
import { DanubenetHistoryModule } from './danubenet-history/danubenet-history.module';
import { HrWhatsappUpdatesModule } from './hr-whatsapp-updates/hr-whatsapp-updates.module';
import { LeaveOfAbsenceModule } from './leave_of_absence/leave_of_absence.module';
import { CandidateTrackerModule } from './candidate-tracker/candidate-tracker.module';
import { ScheduleAuditModule } from './schedule_audit/schedule-audit.module';


dotenv.config();
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true, // Hace que las variables estén disponibles en todo el proyecto
      envFilePath: '.env', // Asegúrate de que apunta al archivo correcto
    }),

    TypeOrmModule.forRoot({
      type: 'postgres',
      host: process.env.POSTGRES_HOST,
      port: +(process.env.POSTGRES_PORT ?? 25060),
      database: process.env.POSTGRES_DB,
      username: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
      autoLoadEntities: true,
      synchronize: false,
      ssl: {
        rejectUnauthorized: false, // Úsalo solo si tienes certificados autofirmados
      },
      logging: false,
      extra: {
        max: 15,
        idleTimeoutMillis: 20000,
        connectionTimeoutMillis: 10000,
        keepAlive: true,
        keepAliveInitialDelayMillis: 10000,
      },
      // ✅ Aquí defines solo las entidades que SÍ quieres que entren en las migraciones
      entities: [
        __dirname + '/time_off_request/entities/*.entity.{ts,js}',
        __dirname + '/activity_request/entities/*.entity.{ts,js}',
        __dirname + '/schedule/entities/*.entity.{ts,js}',
        __dirname + '/departments/entities/*.entity.{ts,js}',
        __dirname + '/fixed_schedule/entities/*.entity.{ts,js}',
        __dirname + '/Employee_schedule/entities/*.entity.{ts,js}',
        __dirname + '/schedule_event/entities/*.entity.{ts,js}',
        __dirname + '/logbook/entities/*.entity.{ts,js}',
        __dirname + '/company/entities/*.entity.{ts,js}',
        __dirname + '/type_of_schedule/entities/*.entity.{ts,js}',
        __dirname + '/position/entities/*.entity.{ts,js}',
        __dirname + '/gender/entities/*.entity.{ts,js}',
        __dirname + '/worker_category/entities/*.entity.{ts,js}',
        __dirname + '/ethnicity/entities/*.entity.{ts,js}',
        __dirname + '/marital_status/entities/*.entity.{ts,js}',
        __dirname + '/type_of_job/entities/*.entity.{ts,js}',
        __dirname + '/race/entities/*.entity.{ts,js}',
        __dirname + '/type_of_staff/entities/*.entity.{ts,js}',
        __dirname + '/OfficeSupply/entities/*.entity.{ts,js}',
        __dirname + '/Facility/entities/*.entity.{ts,js}',
        __dirname + '/Checklist/entities/*.entity.{ts,js}',
        __dirname + '/i-care/entities/*.entity.{ts,js}',
        __dirname + '/employees/entities/*.entity.{ts,js}', // <-- Solo las entidades de Employees
        __dirname + '/employees/entities/crm-permissions.entity.{ts,js}', // <-- Solo si quieres que esta también entre en migraciones
        __dirname + '/i_care_reasons/entities/*.entity.{ts,js}', // <-- Solo las entidades de ICareReasons
        __dirname + '/employee-accounting/entities/*.entity.{ts,js}', // <-- Solo las entidades de EmployeeAccounting
        __dirname + '/Holidays/entities/*.entity.{ts,js}',
        __dirname + '/instructor_services/entities/*.entity.{ts,js}', // <-- Solo las entidades de InstructorServices
        __dirname + '/instructor_restrictions/entities/*.entity.{ts,js}', // <-- Solo las entidades de InstructorRestrictions
        __dirname + '/instructor_vehicle_pickup_dropoff/entities/*.entity.{ts,js}', // <-- Solo las entidades de InstructorVehiclePickupDropoff
        __dirname + '/happy_form/entities/*.entity.{ts,js}', // <-- Solo las entidades de HappyForm
        __dirname + '/timesheet-records/entities/*.entity.{ts,js}', // <-- Solo las entidades de TimesheetRecords
        __dirname + '/inventory/entities/*.entity.{ts,js}',
        __dirname + '/bank-deposits/entities/*.entity.{ts,js}',
        __dirname + '/instructor-payroll/entities/*.entity.{ts,js}',
        __dirname + '/absence/entities/*.entity.{ts,js}',
        __dirname + '/danubenet-history/entities/*.entity.{ts,js}', // <-- Tabla la crea/administra nova-one-backend, hr_backend solo lee
        __dirname + '/leave_of_absence/entities/*.entity.{ts,js}',
        __dirname + '/candidate-tracker/entities/*.entity.{ts,js}',
      ],
    }),
    TimeOffRequestModule,
    TimeOffV2Module,
    ActivityRequestModule,
    AbsenceModule,
    EmployeesModule,
    DepartmentsModule,
    EmployeeScheduleModule,
    FixedScheduleModule,
    ScheduleEventModule,
    LogbookModule,
    CompanyModule,
    TypeOfScheduleModule,
    PositionModule,
    GenderModule,
    WorkerCategoryModule,
    EthnicityModule,
    MaritalStatusModule,
    TypeOfJobModule,
    RaceModule,
    TypeOfStaffModule,
    OfficeSuppliesModule,
    FacilitiesModule,
    Facility,
    ChecklistModule,
    ICareModule,
    AgreementModule,
    Review360Module,
    EmployeeFileModule,
    DisciplinaryRecordModule,
    PettyCashEcuadorModule,
    EmployeesV2Module,
    ICareReasonsModule,
    EmployeeAccountingModule,
    PayrollModule,
    HolidaysModule,
    InstructorServicesModule,
    InstructorRestrictionsModule,
    InstructorVehiclePickupDropoffModule,
    HappyFormModule,    
    InventoryModule,
    BankDepositsModule,
    InstructorPayrollModule,
    TeacherPayrollModule,
    AssignmentPayrollModule,
    NoShowPayrollModule,
    AssignmentRateTypesModule,
    IpSummaryModule,
    HrsAutorizadasModule,
    PayrollProcessedModule,
    DanubenetHistoryModule,
    HrWhatsappUpdatesModule,
    LeaveOfAbsenceModule,
    TimesheetRecordsModule,
    CandidateTrackerModule,
    ScheduleAuditModule,
  ],
})
export class AppModule { }
