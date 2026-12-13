module.exports = function deferred() {
    const task = {};
    task.promise = new Promise((resolve, reject) => {
        task.resolve = resolve;
        task.reject = reject;
    });
    return task;
};
