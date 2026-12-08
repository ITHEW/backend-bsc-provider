/**
 * Autentikasi server-to-server untuk aplikasi Laravel BalanceScoreCardHBT.
 * Menggunakan header X-BSC-API-KEY.
 */
export function requireBscApiKey(req, res, next) {
  const expectedKey = process.env.BSC_API_KEY;
  if (!expectedKey) {
    return res.status(500).json({
      status: false,
      code: 'API_KEY_NOT_CONFIGURED',
      message: 'BSC_API_KEY belum dikonfigurasi pada server.',
    });
  }

  const provided = req.headers['x-bsc-api-key'];
  if (!provided || provided !== expectedKey) {
    return res.status(401).json({
      status: false,
      code: 'INVALID_API_KEY',
      message: 'Header X-BSC-API-KEY tidak valid atau tidak ditemukan.',
    });
  }

  return next();
}
