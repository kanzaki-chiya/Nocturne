const clientId = process.env.NOCTURNE_GOOGLE_CLIENT_ID;
const clientSecret = process.env.NOCTURNE_GOOGLE_CLIENT_SECRET;
export const googleDefine = {
  __NOCTURNE_GOOGLE__:
    clientId && clientSecret ? JSON.stringify({ clientId, clientSecret }) : "undefined",
};
