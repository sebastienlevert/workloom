// Reporting observations are optional; a native RPC may never answer.
export async function boundedReportRead(read) {
  const controller = new AbortController();
  let timeout;
  try {
    const deadline = new Promise((resolve) => {
      timeout = setTimeout(() => { resolve(); controller.abort(); }, 1000);
    });
    return await Promise.race([deadline, Promise.resolve().then(() => read(controller.signal))]);
  } finally { clearTimeout(timeout); }
}
