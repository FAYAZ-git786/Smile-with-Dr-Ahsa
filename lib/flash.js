function flashMiddleware(req, res, next) {
  const messages = Array.isArray(req.session?.flashMessages) ? req.session.flashMessages : [];
  res.locals.flashMessages = messages;
  if (req.session) {
    req.session.flashMessages = [];
  }

  req.flash = (category, message, action = null) => {
    if (!req.session) return;
    if (!Array.isArray(req.session.flashMessages)) {
      req.session.flashMessages = [];
    }
    const item = { category, message };
    if (action && action.url && action.label) {
      item.actionUrl = action.url;
      item.actionBrowserUrl = action.browserUrl || null;
      item.actionLabel = action.label;
      item.actionExternal = Boolean(action.external);
    }
    req.session.flashMessages.push(item);
  };

  next();
}

module.exports = { flashMiddleware };
