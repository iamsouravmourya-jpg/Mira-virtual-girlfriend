"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.sseData = sseData;
async function* sseData(res) {
    if (!res.body)
        return;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buf += dec.decode(value, { stream: true });
            for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
                const line = buf.slice(0, i).replace(/\r$/, '');
                buf = buf.slice(i + 1);
                if (line.startsWith('data:'))
                    yield line.slice(5).trim();
            }
        }
    }
    finally {
        await reader.cancel().catch(() => undefined);
    }
}
