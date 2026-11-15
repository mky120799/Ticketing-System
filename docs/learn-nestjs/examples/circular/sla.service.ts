// Lesson 14: the other half of the circular dependency.
import { Injectable } from '@nestjs/common';
import { CasesService } from './cases.service';

@Injectable()
export class SlaService {
  constructor(readonly cases: CasesService) {}
}
