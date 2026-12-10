// Reporting observations are optional; a native RPC may never answer.
export async function boundedReportRead(read) {
  let timeout;
  try {
    return await Promise.race([new Promise((resolve) => { timeout = setTimeout(resolve, 1000); }), Promise.resolve().then(read)]);
  } finally { clearTimeout(timeout); }
}
