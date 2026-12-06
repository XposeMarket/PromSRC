const publisher = process.env.WINDOWS_SIGNING_PUBLISHER?.trim();
if (!publisher) throw new Error('Set WINDOWS_SIGNING_PUBLISHER to the signing profile certificate subject.');

module.exports = {
  extends: './electron-builder-public.yml',
  win: {
    publisherName: publisher,
    signtoolOptions: {
      signingHashAlgorithms: ['sha256'],
      sign: './scripts/sign-windows-release.cjs',
    },
  },
};
