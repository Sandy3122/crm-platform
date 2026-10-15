# CRM Product Vision

## Vision

Build a multi-tenant SaaS CRM that can support multiple companies from one platform.

The CRM should initially support Dental / Healthcare businesses, while the underlying platform remains reusable for other industries.

## Core Philosophy

The platform should clearly separate:

1. Core CRM capabilities
2. Tenant-specific configuration
3. Reusable platform capabilities
4. Industry-specific modules

Normal customer-specific requirements should be configurable without requiring code changes.

## Long-Term Goals

- Multi-tenancy
- Dynamic customization
- API-first architecture
- External integrations
- Workflow automation
- Analytics
- AI capabilities
- Strong security
- High reliability
- Horizontal scalability
- Industry adaptability

## Important Principle

Do not make everything dynamic.

Determine carefully what belongs in:

- Core platform
- Configuration
- Domain logic
- Vertical-specific modules
