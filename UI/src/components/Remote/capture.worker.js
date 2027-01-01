import { importCapture } from "./importCapture.js";

self.onmessage = ({ data }) => {
  try {
    self.postMessage({ capture: importCapture(data) });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
