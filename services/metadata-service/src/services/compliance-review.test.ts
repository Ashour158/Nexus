import { describe, it, expect } from 'vitest';
import { validateComplianceReview } from './custom-records.service.js';

describe('compliance evidence', () => {
  const cleared = {outcome:'Cleared',reviewer:'Anne',evidence_link:'https://example.test/proof'};
  it('requires both reviewer and valid evidence for clearance', () => {
    for (const override of [{reviewer:'  '},{evidence_link:''},{evidence_link:'data:foo'}]) {
      expect(()=>validateComplianceReview('compliance_review',{...cleared,...override})).toThrow(/evidence/);
    }
    expect(()=>validateComplianceReview('compliance_review',cleared)).not.toThrow();
  });
  it('allows pending reviews and unrelated modules', () => {
    expect(()=>validateComplianceReview('compliance_review',{outcome:'Pending'})).not.toThrow();
    expect(()=>validateComplianceReview('other',{outcome:'Cleared'})).not.toThrow();
  });
});
