import { CLINICAL_MIME } from '../src/routes/uploadRoutes.js';

describe('clinical file types', () => {
  test.each(['image/jpeg', 'image/heic', 'video/mp4', 'video/quicktime', 'application/pdf', 'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/plain'])('allows %s', (m) => {
    expect(CLINICAL_MIME.test(m)).toBe(true);
  });
  test.each(['application/x-msdownload', 'text/html', 'application/javascript', 'application/pdfx', 'application/zip'])('blocks %s', (m) => {
    expect(CLINICAL_MIME.test(m)).toBe(false);
  });
});
