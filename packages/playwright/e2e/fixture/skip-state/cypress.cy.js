describe('Login', () => {
  it('shows the form', () => {
    cy.visit('/login');
  });

  describe.skip('with SSO', () => {
    it('redirects to the identity provider', () => {
      cy.get('[data-test=sso]').click();
    });
  });
});

context.skip('Admin', () => {
  describe('users', () => {
    it('lists the users', () => {
      cy.visit('/admin/users');
    });
  });
});

describe('Reports', () => {
  before(function () {
    if (!Cypress.env('REPORTS')) this.skip();
  });

  it('exports a report', () => {
    cy.visit('/reports');
  });
});
