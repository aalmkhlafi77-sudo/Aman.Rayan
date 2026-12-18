import { readWorkbook } from './workbook';
self.onmessage = (e) => {
  try {
    self.postMessage(readWorkbook(e.data));
  } catch {
    self.postMessage(null);
  }
};
