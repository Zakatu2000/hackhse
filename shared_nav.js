/**
 * Loads user information from localStorage and updates the navbar.
 * 
 * Expects HTML structure:
 * <div class="user-info">
 *   <span class="user-name">...</span>
 *   <span class="user-role">...</span>
 * </div>
 */
document.addEventListener('DOMContentLoaded', () => {
  const userJson = localStorage.getItem('user');
  if (!userJson) return;

  try {
    const user = JSON.parse(userJson);
    
    // Update all occurrences of user info (in case of multiple headers or mobile views)
    const userNameEls = document.querySelectorAll('.user-name');
    const userRoleEls = document.querySelectorAll('.user-role');
    const userAvatarEls = document.querySelectorAll('.avatar'); // For pages with avatar circle

    userNameEls.forEach(el => {
      el.textContent = user.name || 'Пользователь';
    });

    userRoleEls.forEach(el => {
      el.textContent = user.role || 'Сотрудник';
    });

    userAvatarEls.forEach(el => {
        if (user.avatar) {
            el.textContent = user.avatar;
        } else if (user.name) {
            // Generate initials
            const initials = user.name.split(' ').map(n => n[0]).join('').toUpperCase().substring(0, 2);
            el.textContent = initials;
        }
    });

  } catch (e) {
    console.error('Error parsing user data from localStorage:', e);
  }

  // Logout buttons across pages
  const logoutButtons = document.querySelectorAll('.logout-btn');
  logoutButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      localStorage.removeItem('user');
      window.location.href = '../login/index.html';
    });
  });
});

