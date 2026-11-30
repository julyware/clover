import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';

import { AstSelectComponent } from './ast-select.component';
import { describe, it, expect, beforeEach, vi } from "vitest";

describe('AstSelectComponent', () => {
  let component: AstSelectComponent;
  let fixture: ComponentFixture<AstSelectComponent>;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [AstSelectComponent],
      providers: [provideHttpClient()],
    })
    .compileComponents();
  });

  beforeEach(() => {
    fixture = TestBed.createComponent(AstSelectComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('updates the selected display label when option data changes', () => {
    fixture.componentRef.setInput('data', [{ value: 'Basic Auth', displayName: 'Basic Auth' }]);
    fixture.componentRef.setInput('inputValue', 'Basic Auth');
    fixture.detectChanges();

    fixture.componentRef.setInput('data', [{ value: 'Basic Auth', displayName: '基本授权' }]);
    fixture.detectChanges();

    expect(component.selectedOption.displayName).toBe('基本授权');
  });
});
