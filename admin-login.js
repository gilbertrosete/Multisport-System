/* Administrator login page.
   Uses its own door (/admin-login). Customers sign in at /login instead. */
(function () {
    'use strict';
    var API = '/api';
    var form = document.getElementById('adminLoginForm');
    var msg = document.getElementById('adminLoginMsg');
    var btn = document.getElementById('adminLoginBtn');
    if (!form) return;

    function say(text, ok) { msg.textContent = text || ''; msg.className = 'admin-login-msg' + (ok ? ' ok' : ''); }

    form.addEventListener('submit', async function (e) {
        e.preventDefault();
        var email = document.getElementById('adminEmail').value.trim();
        var password = document.getElementById('adminPassword').value;
        if (!email || !password) { say('Please enter your email and password.'); return; }

        btn.disabled = true; say('Signing in...', true);
        try {
            var res = await fetch(API + '/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: email, password: password, portal: 'admin' })
            });
            var data = await res.json().catch(function () { return {}; });
            if (data.success && data.user && data.user.role === 'admin' && data.token) {
                try {
                    localStorage.removeItem('multisportLoggedInUser');
                    localStorage.removeItem('multisportUserToken');
                    localStorage.setItem('multisportAdminSession', JSON.stringify(data.user));
                    localStorage.setItem('multisportAdminToken', data.token);
                } catch (err) { /* ignore */ }
                say('Signed in. Opening the dashboard...', true);
                window.location.href = 'admin-dashboard';
                return;
            }
            say(data.message || 'Invalid email or password.');
        } catch (err) {
            say('Could not reach the server. Please try again.');
        }
        btn.disabled = false;
    });
})();