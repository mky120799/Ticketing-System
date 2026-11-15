// Lesson 14: one half of a circular dependency across two files (see di-demo.ts, section C).
import { Injectable } from '@nestjs/common';
import { SlaService } from './sla.service';

@Injectable()
export class CasesService {
  constructor(readonly sla: SlaService) {}
}
