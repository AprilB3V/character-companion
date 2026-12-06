function workerEnvironment(environment = process.env) {
    return Object.fromEntries(Object.entries(environment).filter(
        ([key]) => key.toUpperCase() !== 'JINGJING_OBSERVE_TOKEN',
    ));
}

module.exports = { workerEnvironment };
