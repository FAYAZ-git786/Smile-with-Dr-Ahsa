function flashMiddleware(req, res, next) {
  const messages = Array.isArray(req.session?.flashMessages) ? req.session.flashMessages : [];
  res.locals.flashMessages = messages;
  if (req.session) {
    req.session.flashMessages = [];
  }

  req.flash = (category, message) => {
    if (!req.session) return;
    if (!Array.isArray(req.session.flashMessages)) {
      req.session.flashMessages = [];
    }
    req.session.flashMessages.push({ category, message });
  };

  next();
}

module.exports = { flashMiddleware };
